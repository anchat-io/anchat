/**
 * The one presence sender of this device.
 *
 * Everything that reports presence — the lifecycle hook (AppState, heartbeat,
 * reconnect) AND the Ghost Trail toggle — asks the same `PresenceCoalescer`
 * for it, so a second sender can never leave `delivered` believing something
 * peers do not hold. The instance lives here, keyed by account, because the
 * hook re-keys often and the settings flow is not inside it.
 */

import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { updatePresence } from "@/core/use-cases/settings";
import { isClientReady } from "@/infrastructure/sdk/client";
import { logger } from "@/infrastructure/logger";
import { PresenceCoalescer, type PresenceStatus } from "@/shared/presenceCoalescer";
import { settleWithin } from "@/infrastructure/infraLifetime";
import { RPC_ROUND_TRIP_MS } from "@/infrastructure/sync/types";
import { lockStanding, standingAllowsOnline, type LockStanding } from "@/shared/presenceGate";

/**
 * Settle window for app-state → presence. Requests inside it collapse to the
 * last one, so rapid foreground/background flips (and Metro reload bursts, and
 * an unlock's pile of triggers) become ONE ephemeral presence ping after the
 * churn settles. Presence is best-effort, so a ~1.5s delay on online is
 * imperceptible. Urgent requests (background OFFLINE, the Ghost Trail toggle)
 * skip it.
 */
const PRESENCE_DEBOUNCE_MS = 1500;

const CLIENT_READY_MAX_WAIT_MS = 5000;
const CLIENT_READY_POLL_MS = 100;

async function waitForClientReady(maxWaitMs: number): Promise<boolean> {
  const startTime = Date.now();
  while (!isClientReady() && Date.now() - startTime < maxWaitMs) {
    await new Promise(resolve => setTimeout(resolve, CLIENT_READY_POLL_MS));
  }
  return isClientReady();
}

/** Not sent, and why. One log shape so the reasons stay distinguishable in the log. */
function withheld(
  reason: "no_infra" | "other_account" | "not_member" | "app_locked" | "lock_resolving",
  status: PresenceStatus,
): false {
  logger.debug("presence.withheld", { reason, status });
  return false;
}

/**
 * App Lock gate on every ONLINE ping. The triggers ask only when the
 * lock lets the device show online, but this is the last stop before the write:
 * a trigger that was due before the lock came down (the settle window, a flight
 * in the air, the Ghost Trail toggle) must not leave after it. "Locked" and "not
 * resolved yet" are two reasons, as they are two facts. OFFLINE is never refused.
 */
function lockRefuses(
  status: PresenceStatus,
  standing: LockStanding,
): "app_locked" | "lock_resolving" | null {
  if (status !== "ONLINE" || standingAllowsOnline(standing)) return null;
  return standing === "resolving" ? "lock_resolving" : "app_locked";
}

/**
 * Send one presence update, or say plainly why not. True only when the
 * ephemeral ping reached the server — the coalescer records "what peers hold"
 * from this answer, so a withheld or failed update must not read as delivered.
 */
export async function deliverPresence(userId: string, status: PresenceStatus): Promise<boolean> {
  const coveredBefore = lockRefuses(status, lockStanding.get());
  if (coveredBefore) return withheld(coveredBefore, status);
  if (!(await waitForClientReady(CLIENT_READY_MAX_WAIT_MS))) {
    logger.warn("presence.client_not_ready", { status });
    return false;
  }
  // Infra may not be bootstrapped yet (mount fires before useLocalFirstBootstrap
  // resolves). The next trigger — reconnect, foreground, heartbeat — sends.
  const infra = tryGetLocalFirstInfra();
  if (!infra) return withheld("no_infra", status);
  // The infra can belong to ANOTHER account than the one this update is for: an
  // account switch builds a new one while a delivery for the old user is still
  // waiting on the client. Writing it through would set the old user's status
  // on the new account's database and publish it under the new session.
  if (infra.selfUserId() !== userId) return withheld("other_account", status);
  // A device that is not a device of its account has no presence to publish:
  // the server refuses it.
  if (!infra.isThisDeviceMember()) return withheld("not_member", status);
  // GHOST TRAIL GUARD on every ONLINE ping. The `isIncognito` PROP can lag
  // (AuthProvider re-derives it async off users_changed), so the heartbeat was
  // re-ONLINE-ing a ghost user ~25s after the toggle's explicit OFFLINE — the
  // green dot came back. Read the FRESH flag from the local DB (source of truth,
  // ~5ms) and refuse to broadcast ONLINE while ghost is on. OFFLINE is always
  // allowed. This is the same always-fresh gate the typing path uses — robust,
  // no stale-prop dependency.
  if (status === "ONLINE") {
    try {
      const me = await infra.userRepo.findById(userId);
      if (me?.ghost_trail_enabled) {
        logger.debug("presence.online_suppressed_ghost_trail", { userId });
        return false;
      }
    } catch (err) {
      // Fail closed: a transient read error must not let a ghost user leak
      // ONLINE. Skipping one ping is harmless (the heartbeat retries).
      logger.warn("presence.ghost_check_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }
  // The ghost read above is the last await before the write. If the account was
  // switched or torn down during it, this update is for an account that is gone.
  if (tryGetLocalFirstInfra() !== infra) return withheld("other_account", status);
  // The lock can come down while the client is awaited and the ghost flag read.
  const coveredAfter = lockRefuses(status, lockStanding.get());
  if (coveredAfter) return withheld(coveredAfter, status);
  const outcome = await updatePresence(
    { userId, status },
    { db: infra.db, userRepo: infra.userRepo, rpc: infra.rpc },
  );
  return outcome === "published";
}

let current: { userId: string; coalescer: PresenceCoalescer } | null = null;

/**
 * The presence coalescer of `userId`. The same instance for as long as the
 * account is the same — what peers hold about one account says nothing about
 * another, so a different account gets a fresh one and the old one forgets.
 */
export function presenceFor(userId: string): PresenceCoalescer {
  if (current?.userId === userId) return current.coalescer;
  // The account that is replaced is gone, not merely quiet: its late requests
  // (the lock standing flipping on the change) must not reach a stopped socket.
  current?.coalescer.close();
  current = { userId, coalescer: newCoalescer(userId) };
  return current.coalescer;
}

function newCoalescer(userId: string): PresenceCoalescer {
  return new PresenceCoalescer(status => deliverPresence(userId, status), PRESENCE_DEBOUNCE_MS);
}

/**
 * How long a goodbye may take: one presence request's own lifetime (the rpc's
 * round trip) plus the wait `deliverPresence` gives the client to be ready. Both
 * are facts of the send, so there is no timer constant of its own.
 */
const FAREWELL_BUDGET_MS = RPC_ROUND_TRIP_MS + CLIENT_READY_MAX_WAIT_MS;

/**
 * The account says OFFLINE while it can still be heard: an urgent
 * OFFLINE, awaited, and then the coalescer is closed. Callers run it BEFORE the
 * rpc stops — after, `presence.update` rejects `WsRpcClient stopped` and contacts
 * keep seeing the account online until its heartbeat lapses. Used by the logout,
 * and the in-place account switch (before it points the session at the next
 * account), so the order is one rule.
 *
 * An account whose coalescer is already closed has said it: nothing is sent. An
 * account with no coalescer (the presence hook is not mounted) gets a single-use
 * one for the goodbye.
 *
 * Bounded by facts first, time second: with no open connection to the account
 * (the rpc is not `connected`, the SDK client is not ready, the infra is not the
 * account's) there is nothing to say it on, so it is skipped AT ONCE and answered
 * `not_connected` for the caller to name; the coalescer is closed all the same.
 * The budget applies only to a request actually sent. Never rejects: a goodbye
 * that cannot be sent is named by `settleWithin`.
 */
export type FarewellOutcome = "said" | "already_said" | "not_connected";

function canBeHeard(userId: string): boolean {
  const infra = tryGetLocalFirstInfra();
  return (
    infra !== null &&
    infra.selfUserId() === userId &&
    isClientReady() &&
    infra.rpc.getConnectionState() === "connected"
  );
}

export async function farewellPresence(userId: string): Promise<FarewellOutcome> {
  const held = current?.userId === userId ? current.coalescer : null;
  if (held?.isClosed) return "already_said";
  const coalescer = held ?? newCoalescer(userId);
  if (!canBeHeard(userId)) {
    coalescer.close();
    return "not_connected";
  }
  coalescer.request("OFFLINE", { urgent: true });
  await settleWithin(FAREWELL_BUDGET_MS, { "presence farewell": coalescer.idle() });
  coalescer.close();
  return "said";
}

/** The account no longer acts for itself: nothing it said before stands. */
export function forgetPresence(): void {
  current?.coalescer.forget();
  // A closed coalescer stays for its own account until here, so a stray
  // `presenceFor` after the goodbye cannot reopen it; the account that signs in
  // again is a new fact and gets a new one.
  if (current?.coalescer.isClosed) current = null;
}

/**
 * A teardown failed after the farewell and the account is still signed in: it
 * speaks for itself again. The same instance, because the presence hook holds it.
 */
export function reopenPresence(userId: string): void {
  if (current?.userId === userId) current.coalescer.reopen();
}
