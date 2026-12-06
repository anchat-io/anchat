/**
 * MISSED CALLS SEEN ON ONE DEVICE ARE SEEN ON EVERY DEVICE OF THE ACCOUNT.
 *
 * A ring reaches every device of the account, and each device it was missed on writes its own
 * MISSED row and posts its own notice (the history is local, no server call log, no
 * `call.missed` wake). Opening the Calls tab marked them seen on THAT device only, so a sibling
 * kept its notice and its red dot. The fix rides what a chat's read already rides: a control
 * deposited to this account's OWN other devices (`dm.control`, peer = self, as a file's caps
 * want to an own device), sealed device to device, with a QUIET wake (`quietWakeOf`) so a
 * sibling that is asleep pulls it, applies it and takes its notices down.
 *
 *   `calls.seen {call_ids: [...]}`: "these missed calls are seen".
 *
 * THE HISTORY STAYS WHERE IT IS. Call history is deliberately NOT synced between
 * the account's devices: an outgoing call stays only on the device that placed it, and no call
 * list, peer, duration, status or time leaves a device by this path. What travels is the ids of
 * the MISSED rows the sender's mark has just flipped from unseen to seen — and only those.
 *
 * IDS, NOT A TIME. A watermark ("seen up to <instant>") compared one device's
 * clock with another's, so a skewed clock left a call uncleared, and it cleared a call that rang
 * only on the receiver, which the person never saw. An id names exactly the call the person saw.
 *
 * SENT ONLY WHEN THE MARK FLIPPED A ROW (`markMissedCallsSeen`), in the same transaction, cut to
 * what one control holds (`callsSeenIdsPerControl`): a focus that finds nothing unseen sends
 * nothing, and the receiver's apply never sends (so two devices cannot ping-pong).
 *
 * APPLIED IDEMPOTENTLY. The receiver marks its unseen MISSED rows of exactly those ids (1:1 and
 * group), then — after the commit — takes down exactly their notices and re-reads the badge
 * (`call_history_changed`). A row already seen is untouched: the same ids twice mark nothing.
 *
 * A LATE RING. The receiver keeps the ids for 7 days (`calls_seen_elsewhere`, local 0339): a
 * ring it records as MISSED after they arrived (one it learned of late) is written seen, and no
 * notice is posted for it (`recordCallLocal`, `GroupCallRepository`).
 *
 * AN OLDER BUILD does not know the label: its opener refuses it `DM_EVENT_UNKNOWN_LABEL`, the
 * deposit is acked and dropped with a warning (`mailbox.deposit_refused`). Nothing else.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import type { OpenedControlFields } from "@/infrastructure/delivery/interfaces";
import { DM_CONTROL_OP, newEventId } from "@/infrastructure/delivery/doorKeeper";
import { dmControlCapacity } from "@/data/crypto/v2/dmEvent";
import { callsSeenIdsPerControl, DM_CONTROL_ID_MAX } from "@/data/crypto/v2/dmControlBounds";
import { rememberCallsSeenElsewhere } from "@/data/repositories/callsSeenElsewhere";
import { logger } from "@/infrastructure/logger";

/** The command an applied `calls.seen` raises after its commit: `{ callIds: string[] }`. */
export const MISSED_CALLS_SEEN_ELSEWHERE = "missed_calls_seen_elsewhere";

/**
 * The most ids a reader takes from one `calls.seen`: above what any control holds
 * (`callsSeenIdsPerControl`, about a dozen at the widest id), so a well-formed one is never
 * refused, and a bound on the work one deposit can ask.
 */
export const CALLS_SEEN_READ_MAX = 200;

type Outbox = { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };

/**
 * Tell this account's other devices which missed calls were just seen here, in `tx` (the
 * transaction that marked them). One control per what a control holds.
 */
export async function queueMissedCallsSeen(
  tx: Tx,
  outbox: Outbox,
  input: { selfUserId: string; callIds: readonly string[] },
): Promise<number> {
  // An id past the control's bound would fail its control at the plan, for good, and the
  // other ids with it: left out, said. (Every call id the app makes is a UUID.)
  const ids = input.callIds.filter(id => id.length > 0 && id.length <= DM_CONTROL_ID_MAX);
  if (ids.length < input.callIds.length) {
    logger.warn("call.missed_seen_id_unsendable", { count: input.callIds.length - ids.length });
  }
  const per = callsSeenIdsPerControl(dmControlCapacity("calls.seen"));
  let queued = 0;
  for (let i = 0; i < ids.length; i += per) {
    const eventId = newEventId();
    await outbox.enqueue(tx, {
      op: DM_CONTROL_OP,
      idempotency_key: `calls-seen:${eventId}`,
      payload: {
        type: "calls.seen",
        // Addressed to this account itself: the planner sends it to the OTHER devices alone.
        peer_user_id: input.selfUserId,
        event_id: eventId,
        own_copy: false,
        // The ids alone: never a time, a peer or anything else of a call.
        // MUTATION: the rows themselves sent — the account's call history leaks between devices.
        body: { call_ids: ids.slice(i, i + per) },
      },
    });
    queued++;
  }
  return queued;
}

export interface ApplyMissedCallsSeenDeps {
  selfUserId: string;
  callHistoryRepo: {
    markMissedSeenIds(
      userId: string,
      callIds: readonly string[],
      seenAtIso: string,
      tx: Tx,
    ): Promise<string[]>;
  };
  groupCallRepo: {
    markMissedSeenIds(
      userId: string,
      callIds: readonly string[],
      seenAtIso: string,
      tx: Tx,
    ): Promise<string[]>;
  };
  now?: () => number;
}

export type MissedCallsSeenOutcome = "applied" | "nothing-unseen" | "not-own" | "malformed";

/** The ids of a `calls.seen` body, or null when it is not one. */
function callIdsOf(body: Record<string, unknown> | null): string[] | null {
  const ids = body?.call_ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > CALLS_SEEN_READ_MAX) return null;
  if (
    !ids.every(id => typeof id === "string" && id !== "" && id.length <= DM_CONTROL_ID_MAX) ||
    new Set(ids).size !== ids.length
  ) {
    return null;
  }
  return ids as string[];
}

/** `calls.seen` from an own device, in the deposit's transaction. */
export async function applyMissedCallsSeen(
  e: OpenedControlFields,
  tx: Tx,
  deps: ApplyMissedCallsSeenDeps,
): Promise<MissedCallsSeenOutcome> {
  // The pipeline already holds it to `own-devices`; said again where the rows are written.
  // MUTATION: any sender — a contact's deposit clears this account's missed calls.
  if (e.sender.userId !== deps.selfUserId) return "not-own";
  const callIds = callIdsOf(e.body);
  if (!callIds) return "malformed";
  const nowMs = (deps.now ?? Date.now)();
  const seenAt = new Date(nowMs).toISOString();
  // Kept whether or not a row is here yet: a ring recorded later is written seen.
  // MUTATION: not kept — a ring this device learns of late posts a notice the person saw.
  await rememberCallsSeenElsewhere(tx, callIds, nowMs);
  const marked = [
    ...(await deps.callHistoryRepo.markMissedSeenIds(deps.selfUserId, callIds, seenAt, tx)),
    ...(await deps.groupCallRepo.markMissedSeenIds(deps.selfUserId, callIds, seenAt, tx)),
  ];
  // MUTATION: emitted when nothing changed — the same ids again re-read the badge and re-run a
  // focused Calls tab's mark for nothing.
  if (marked.length === 0) return "nothing-unseen";
  tx.emit("call_history_changed");
  tx.emit(MISSED_CALLS_SEEN_ELSEWHERE, { callIds: marked });
  return "applied";
}
