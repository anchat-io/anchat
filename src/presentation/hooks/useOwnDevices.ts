/**
 * This account's own signed device roster, for the user to look at.
 *
 * The roster has been the membership authority since B1 and has never been
 * visible to the person it belongs to. Without this screen there is no way to
 * answer "what devices can read my messages" — the one question the roster
 * exists to make answerable — and no surface for device linking to live on.
 *
 * Read over the network on demand rather than from the local database. The
 * roster IS a server document: a cached copy would answer a question about the
 * past, and "which devices are on my account right now" is not a question
 * worth answering from a cache. The stack does the reading, as a job of its
 * lifetime, while a screen watches (`infra.watchOwnDevices`), and publishes the
 * view; this hook does no database or network read.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "./useInfraReactivity";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { renewalSignerFromSeed } from "@/data/crypto/v2/selfAccountIdentity";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import type { PendingDevice } from "@/data/crypto/v2/ownRosterDiff";
import {
  OWN_DEVICES_LOADING,
  ownDevicesTopic,
  type OwnDevices,
} from "@/infrastructure/sync/ownDevicesView";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { deriveAccountIdentity } from "@/data/crypto/v2/accountIdentity";
import { reviewOwnRoster } from "@/core/use-cases/deviceIdentity/reviewOwnRoster";
import { getWrapKey, keychainDeliveryKeyStore } from "@/data/crypto/v2/secretStore";
import { LIFETIME_POLICY } from "@/config/credentialPolicy";
import { formatStrictTime, parseStrictTime } from "@/data/crypto/v2/strictTime";
import type { RosterIntent } from "@/core/use-cases/deviceIdentity/ownRosterChange";
import { loadOwnRosterSigning } from "@/core/use-cases/deviceIdentity/ownRosterSigning";
import {
  runRosterIntent,
  type RosterIntentOutcome,
} from "@/core/use-cases/deviceIdentity/runRosterIntent";
import type { RosterChainHead } from "@/data/crypto/v2/rosterChain";
import { requireStepUp } from "@/features/auth/stepUp/requireStepUp";
import { acknowledgeNewDevices } from "@/core/use-cases/deviceIdentity/acknowledgeNewDevices";

function readUserId(): string | null {
  return authStore.getState().userId ?? null;
}

const NO_PENDING: PendingDevice[] = [];

interface UseOwnDevicesReturn extends OwnDevices {
  loading: boolean;
  /** Set when the roster could not be read at all, as opposed to being absent. */
  error: string | null;
  /**
   * Devices that joined this account without this device adding them, and that
   * the user has not yet said were theirs. Stays until acknowledged — a
   * warning about a stranger reading your messages must not expire on its own.
   */
  /** Devices "was this you?" asks about — see `PendingDevice`. */
  pendingDevices: PendingDevice[];
  /** "That was me" for exactly these devices — the ones the pressed banner names. */
  acknowledge: (deviceIds: readonly string[]) => Promise<void>;
  /**
   * Removals signed here that have not landed, and how far each got — read
   * from the outbox, so it survives a restart and covers every device a
   * removal names (a rebuilt one included), not only the ones tapped.
   */
  removing: ReadonlyMap<string, "sending" | "stalled">;
  /** Revoked entries whose clearing has been signed and enqueued but not yet confirmed. */
  clearing: readonly string[];
  /**
   * Remove another device from this account.
   *
   * Signing material is derived from the seed here, used, and left to go out
   * of scope — `I_acct` is used cold and never held in application
   * state between calls.
   */
  revoke: (deviceId: string) => Promise<void>;
  /**
   * Remove every device but this one, in ONE roster link — for the
   * owner who suspects the seed is out.
   */
  revokeAllOthers: () => Promise<void>;
  /**
   * Drop a device from the Removed record. Clears the account's note that the
   * removal happened; it does not put the device back — see
   * `forgetRevokedDevice`.
   */
  forget: (deviceId: string) => Promise<void>;
  /**
   * Hand the primary role to another device — only the primary,
   * after step-up. A transfer changes nothing else, and is never combined with
   * an approval. Rejects with `PrimaryTransferMootError` when it can no longer
   * be made (the target was removed meanwhile, or this device is not primary).
   */
  makePrimary: (deviceId: string) => Promise<void>;
  refresh: () => Promise<void>;
}

/** A primary transfer that could not be made any more, and why. */
export class PrimaryTransferMootError extends Error {
  constructor(readonly reason: "not-primary" | "target-gone" | "lapsed") {
    super(`the primary role could not be handed on (${reason})`);
    this.name = "PrimaryTransferMootError";
  }
}

/**
 * Sign and enqueue one change to our own roster, from a present session whose
 * step-up the caller has already asked: signing material loaded for
 * this change alone — `I_acct` cold, this device's `I_dev` as co-signer,
 * and the head this device verified and RECORDED (the next link names its hash;
 * a head merely fetched for the screen is not one this device accepted).
 */
export async function changeOwnRoster(
  intent: RosterIntent,
): Promise<{ outcome: RosterIntentOutcome; head: RosterChainHead }> {
  const { userId, rootId } = authStore.getState();
  if (!userId || !rootId) throw new Error("changeOwnRoster: no signed-in account");
  const seed = await SeedStorage.loadSeed(rootId);
  if (!seed) throw new Error("changeOwnRoster: no seed available to sign the roster");
  const infra = getLocalFirstInfra();
  const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
  if (!deviceId) throw new Error("changeOwnRoster: this device holds no identity");
  // Build on the NEWEST head this device can verify: re-read and record the
  // chain first. A change built on an older recorded head would only lose
  // the race to a link already on the server and have to be rebuilt.
  await reviewOwnRoster(
    {
      userId,
      deviceId,
      accountPublicKey: deriveAccountIdentity(seed).publicKey,
      nowIso: new Date().toISOString(),
    },
    {
      db: infra.db,
      ownRoster: infra.ownRosterRepo,
      rpc: infra.rpc,
      sessions: infra.ratchetSessionRepo,
      revokedIds: infra.rosterRevokedIdRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      clock: infra.serverClock,
      signRenewal: renewalSignerFromSeed(seed),
      rekeyOwed: infra.groupRekeyOwedRepo,
      activeGroupIds: () => infra.conversationRepo.listActiveGroupIdsForUser(userId),
    },
  );
  const wrapKey = await getWrapKey(rootId);
  const { head, cosigner, accountIdentity } = await loadOwnRosterSigning(
    { userId, deviceId, seed, wrapKey },
    {
      prekeySecrets: infra.devicePrekeySecretRepo,
      ownCredential: infra.ownDeviceCredentialRepo,
      ownRoster: infra.ownRosterRepo,
      revokedIds: infra.rosterRevokedIdRepo,
    },
  );
  // Signed in server time, measured by the review just above.
  const issuedAt = infra.serverClock.issuedAtNotBefore(
    head.roster.issuedAt,
    LIFETIME_POLICY.signedTimeQuantumMs,
  );
  const outcome = await runRosterIntent(
    intent,
    {
      userId,
      head,
      cosigner,
      nowIso: new Date().toISOString(),
      issuedAt,
      policy: LIFETIME_POLICY,
      rosterExpiresAt: formatStrictTime(
        parseStrictTime(issuedAt) + LIFETIME_POLICY.rosterLifetimeMs,
      ),
      // Removing a device stops anyone handing it anything NEW; re-keying
      // retires what it already holds. Owed in the same transaction —
      // for every link, since any link may prune a lapsed device.
      groupsToRekey: await infra.conversationRepo.listActiveGroupIdsForUser(userId),
    },
    {
      db: infra.db,
      rpc: infra.rpc,
      outbox: infra.outboxRepo,
      accountIdentity,
      rekeyOwed: infra.groupRekeyOwedRepo,
      ownRoster: infra.ownRosterRepo,
      joinRequests: infra.accountJoinRequestRepo,
      clock: infra.serverClock,
      deliveryKeys: keychainDeliveryKeyStore(rootId, wrapKey),
      profileCommitment: () => infra.profileRemovalCommitment(),
      archiveKeys: infra.archiveKeyRepo,
    },
  );
  if (
    outcome.kind === "enqueued" &&
    (intent.kind === "revoke" || intent.kind === "revoke-all-others")
  ) {
    // Start paying the re-keys now; every settled sync keeps paying until
    // done. Not awaited: a slow group must not hold the screen.
    infra.drainGroupRekeys().catch(err =>
      logger.warn("groupState.rekey_drain_failed", {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  return { outcome, head };
}

/** The user backed out of the step-up prompt: nothing was signed or sent. */
export class StepUpDeclinedError extends Error {
  constructor() {
    super("confirmation was cancelled");
    this.name = "StepUpDeclinedError";
  }
}

export function useOwnDevices(): UseOwnDevicesReturn {
  // The clearing marker is this screen's own; it finishes on the condition
  // below, against the list its action removes the entry FROM.
  const [clearing, setClearing] = useState<string[]>([]);
  const infra = useInfra();
  const userId = useSyncExternalStore(authStore.subscribe, readUserId, readUserId);
  // No infra (torn down under the open screen): the view on screen
  // stays as it was, and nothing is watched until an infra is back.
  useEffect(() => (infra && userId ? infra.watchOwnDevices() : undefined), [infra, userId]);
  const subscribe = useCallback(
    (onChange: () => void) =>
      infra && userId ? infra.emitter.on(ownDevicesTopic(userId), onChange) : () => {},
    [infra, userId],
  );
  const read = useCallback(
    () => (infra && userId ? infra.ownDevices() : OWN_DEVICES_LOADING),
    [infra, userId],
  );
  const view = useSyncExternalStore(subscribe, read, read);
  const { state, removing, loading, error } = view;
  // The marker clears against the list its action removes the entry FROM, on
  // every published change: a read that raced the write would otherwise drop
  // the marker and put the row back as though the action had failed.
  useEffect(() => {
    const revokedIds = new Set(state.revoked.map(r => r.deviceId));
    setClearing(prev =>
      prev.some(id => !revokedIds.has(id)) ? prev.filter(id => revokedIds.has(id)) : prev,
    );
  }, [view, state.revoked]);
  // Suppressed on a removed device: an "is this you?" prompt is inert once this
  // device can no longer answer for the account.
  const pendingDevices = state.selfRevokedAt ? NO_PENDING : view.pendingDevices;
  const load = useCallback(async () => {
    await getLocalFirstInfra().refreshOwnDevices();
  }, []);

  const acknowledge = useCallback(async (deviceIds: readonly string[]) => {
    const { userId } = authStore.getState();
    if (!userId) return;
    const infra = getLocalFirstInfra();
    // Only the devices the owner answered for: one banner's "That was me"
    // must not clear another banner's warning. A contested device is refused
    // by the repository — removal is its only way off the list.
    await acknowledgeNewDevices(userId, [...deviceIds], {
      db: infra.db,
      ownRoster: infra.ownRosterRepo,
    });
  }, []);

  /** One change to our own roster: the step-up first, then `changeOwnRoster`. */
  const change = useCallback(async (intent: RosterIntent, reason: string) => {
    if (!(await requireStepUp({ reason }))) throw new StepUpDeclinedError();
    return changeOwnRoster(intent);
  }, []);

  const revoke = useCallback(
    async (deviceId: string) => {
      await change({ kind: "revoke", deviceId }, "Remove a device from your account");
      // The roster is unchanged until the outbox reaches the server, so the
      // list still lists the device. Read the removal now queued, so the row
      // says "Removing…" before the button can be pressed again.
      await load();
    },
    [change, load],
  );

  const revokeAllOthers = useCallback(async () => {
    await change({ kind: "revoke-all-others" }, "Remove all your other devices");
    await load();
  }, [change, load]);

  const forget = useCallback(
    async (deviceId: string) => {
      await change({ kind: "clear", deviceId }, "Clear a removed device");
      // Its own marker: the roster still carries the revoked entry until the
      // publish lands, and this one is done when that entry goes.
      setClearing(prev => (prev.includes(deviceId) ? prev : [...prev, deviceId]));
    },
    [change],
  );

  const makePrimary = useCallback(
    async (deviceId: string) => {
      const { outcome } = await change(
        { kind: "transfer-primary", deviceId },
        "Make another device your primary device",
      );
      if (outcome.kind === "moot") throw new PrimaryTransferMootError(outcome.reason);
      if (outcome.kind === "lapsed") throw new PrimaryTransferMootError("lapsed");
      await load();
    },
    [change, load],
  );

  return {
    ...state,
    loading,
    error,
    pendingDevices,
    removing,
    clearing,
    acknowledge,
    revoke,
    revokeAllOthers,
    forget,
    makePrimary,
    refresh: load,
  };
}
