/**
 * Declines made on the phone's own call surface (CallKit, the notification's
 * Decline) that the call manager has not taken yet.
 *
 * What lives here is what does not need a manager: the declines held for one,
 * and what a decline queues before any manager exists (a group ring's decline,
 * noted for its ring; a 1:1 ring's decline writes no row: its `call.reject` goes
 * when its ring opens). What makes a decline outlive the process is the
 * platform's: Android's notification keeps it in a native ledger
 * (`callDeclineLedger.ts`) until it went; iOS keeps nothing. The decision itself (a seated call is rejected, an unseated
 * one is recorded from its id) stays on CallManager, because it reads the
 * manager's private state — the seated call, the answer under way, the server
 * request, the cancelled and declined ids.
 */

import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { recordCallDeclined } from "@/core/use-cases/calls";
import { noteMeshDecline } from "@/calling/mesh/meshDeclines";
import { logger } from "@/infrastructure/logger";
import { DIRECT_RING, ringFields, type NativeRing } from "@/calling/native/callKitRing";

/**
 * What became of a decline.
 *  - `recorded`: the caller was sent it (a 1:1 `call.reject` deposit).
 *  - `queued`: it goes when it can — a group ring's when its ring opens; a 1:1 ring's
 *    `call.reject` when its ring deposit opens (the pull the decline asks for).
 *  - `held`: it is in memory only, until a manager with infra takes it. Lost if
 *    the process dies first — the one outcome a caller must not treat as done.
 *  - `refused`: the server settled the call otherwise (a device of the account
 *    had answered it). Nothing to retry.
 *  - `forbidden`: the server says this account is no party to the call. Nothing
 *    to retry, and nothing to queue.
 *  - `not_found`: the server has no such call, and never will (see declineOnServer).
 *    Same: nothing to retry or queue.
 *  - `ended`: not a decline — the call was answered or outgoing, and was hung up.
 */
export type NativeDeclineOutcome =
  "recorded" | "queued" | "held" | "refused" | "forbidden" | "not_found" | "ended";

/** A decline nobody could take yet: which call, which ring of it, under which account. */
export interface HeldDecline {
  callId: string;
  ring: NativeRing;
  /** The account the decline was made under, or null when nothing named one. */
  account: string | null;
}

/**
 * Declines nobody could take, one per ring (a 1:1 call's id; a group call's id
 * and invitation). Module-level because it must outlive the manager it waits for.
 */
const held = new Map<string, HeldDecline>();

const heldKey = (callId: string, ring: NativeRing) =>
  ring.kind === "mesh" ? `${callId}@${ring.ringId}` : callId;

/** Hold the decline of `ring` of `callId` made under `account` (null: no account was named). */
export function holdDecline(
  callId: string,
  account: string | null,
  ring: NativeRing = DIRECT_RING,
): void {
  held.set(heldKey(callId, ring), { callId, ring, account });
}

/**
 * Take the declines a manager of `userId` is to record, and drop the rest: a
 * decline made under another account is not this one's to send — it would be
 * refused as not its call, or worse, recorded on the wrong account's behalf. A
 * decline that named no account (a CallKit End replayed at a cold start knows
 * only the call's id) goes to whichever manager comes first: the server
 * accepts it only from a party to the call (`forbidden`).
 */
export function takeHeldDeclines(userId: string): HeldDecline[] {
  const taken: HeldDecline[] = [];
  for (const decline of held.values()) {
    if (decline.account === null || decline.account === userId) {
      taken.push(decline);
    } else {
      logger.warn("call.decline_dropped_other_account", { callId: decline.callId });
    }
  }
  held.clear();
  return taken;
}

/** Forget every held decline: the manager they were waiting for is gone for good. */
export function clearHeldDeclines(): void {
  if (held.size > 0) logger.warn("call.declines_dropped", { count: held.size });
  held.clear();
}

/**
 * Queue the decline on the infra up now — and only if that infra is `account`'s.
 * A 1:1 ring's decline writes no outbox row: it is the `call.reject` its ring is
 * answered with when it opens (the manager asks for the pull), and here only the
 * history is asked for, which records nothing without the ring's details
 * (`call.history_decline_unrecorded`; the DECLINED row is written when the ring
 * opens). A group ring's is its `group-call.decline`, noted until its ring opens.
 * With no infra of that account (none yet, or an account switch during the
 * request) the decline is held under its own account and the caller is told
 * `held` — the one outcome that is in memory only.
 *
 * Such a hold survives only until a manager of that account takes it, and the
 * switch's own teardown clears every held decline (clearHeldDeclines, from
 * resetCallManager / endCallsForAccountTeardown): if that runs first, the
 * decline is lost here. Android's notification Decline keeps its own record in
 * the native ledger meanwhile, marked at the next manager's seat; iOS has no
 * such copy, and CallKit may ring again.
 */
export async function queueDecline(
  callId: string,
  account: string,
  ring: NativeRing = DIRECT_RING,
): Promise<"queued" | "held"> {
  const infra = tryGetLocalFirstInfra();
  if (!infra || infra.selfUserId() !== account) {
    holdDecline(callId, account, ring);
    logger.warn("call.decline_held_for_account", {
      callId,
      ...ringFields(ring),
      why: infra ? "infra_of_another_account" : "no_infra",
    });
    return "held";
  }
  if (ring.kind === "mesh") {
    // A group ring's decline needs the seat's secret, which its sealed ring carries:
    // it waits for that ring to open — at the pull asked for now — and is
    // sent then, on a call cap (`MeshCalls.onRing`). No outbox row: a seat op never
    // rides the account's own socket.
    noteMeshDecline(callId, ring.ringId, account);
    void infra.mailboxNotifications.pull().catch((err: unknown) =>
      logger.warn("call.decline_pull_failed", {
        error: err instanceof Error ? err.name : "unknown",
      }),
    );
  } else {
    const deps = {
      db: infra.db,
      outbox: infra.outboxRepo,
      callHistoryRepo: infra.callHistoryRepo,
      conversationRepo: infra.conversationRepo,
    };
    await recordCallDeclined({ callId, declinedAt: new Date().toISOString() }, deps);
  }
  logger.info("call.decline_queued", { callId, ...ringFields(ring) });
  return "queued";
}

/**
 * A decline made while no call manager exists (the app is cold-starting): held
 * for the manager, and — when the infra up now is the account the push named —
 * queued at once (`queueDecline`: a group ring's noted for its ring; a 1:1
 * ring's is answered when the manager that takes the hold, which marks the id
 * declined before it subscribes, opens its ring).
 *
 * A decline that names no account (a replayed CallKit End knows only the call's
 * id) is held and not queued: the manager that takes it records it under its own
 * account, and the server refuses it unless that account is a party to the call.
 */
export async function declineBeforeManager(
  callId: string,
  account: string | null,
  ring: NativeRing = DIRECT_RING,
): Promise<NativeDeclineOutcome> {
  holdDecline(callId, account, ring);
  if (account === null) {
    logger.warn("call.decline_waiting_for_manager", {
      callId,
      ...ringFields(ring),
      queued: false,
      why: "no_account",
    });
    return "held";
  }
  return queueDecline(callId, account, ring);
}
