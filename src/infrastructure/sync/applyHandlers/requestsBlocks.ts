/**
 * SyncEngine apply handlers — blocks slice (the file kept the name it had when
 * it also held the friend requests, since removed).
 *
 * Event coverage:
 *   - group.blocked / .unblocked
 *   - a PERSON block is no server event: it is the account's
 *     own `block` record, projected by the account records' recordProjections, and its effects
 *     (doors revoked, grant rotated, calls ended) are `blockPerson`'s. A
 *     person's CALLS blocked neither: the `call-block` record,
 *     whose projection ends the call another device's block names
 *     (`CALL_BLOCK_LAID`).
 *   - join-request.* and message-request.accepted are routed through
 *     groupsRooms.ts: they manipulate conversation_participants.
 *
 * Required wake-payload contract (from serverless emitters):
 *   a pair's block (oramahost/blocks.go), `v: 3`:
 *     the owner and target (blocker_user_id / blocked_user_id, or
 *     user_id / conversation_id for a group), blocked_at or ended_at, and —
 *     on the owner's own copies only — server_seq, the owner's blocks-topic
 *     seq, whichever topic delivered it.
 */

import type { BlockKind, BlockPair, BlockRepository } from "@/data/repositories/BlockRepository";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { logger } from "@/infrastructure/logger";

export interface RequestBlockApplyDeps {
  blockRepo: BlockRepository;
  selfUserId: () => string | null;
}

/** The block event's version since a block became the state of a pair (oramahost
 *  BlockEventVersion). An older event names an instance, and an end of one
 *  instance is not an end of the pair: applied as one it would unblock a pair
 *  another instance still blocked. The blocks reconcile carries the truth it
 *  lacks. */
const BLOCK_EVENT_VERSION = 3;

function pairOf(
  kind: BlockKind,
  ended: boolean,
  data: Record<string, unknown>,
  eventType: string,
  selfId: string | null,
): BlockPair | null {
  const owner = kind === "GROUP" ? data.user_id : data.blocker_user_id;
  const target = kind === "GROUP" ? data.conversation_id : data.blocked_user_id;
  const at = ended ? data.ended_at : data.blocked_at;
  const { server_seq: seq } = data;
  if (data.v !== BLOCK_EVENT_VERSION) {
    logger.info("blocks.event_before_pair_state_ignored", { type: eventType });
    return null;
  }
  // This user's own block carries the seq of their blocks topic; another's
  // block of them carries none — the blocker's counter is not theirs to watch.
  const mine = owner === selfId;
  const seqOk = mine ? typeof seq === "number" : seq === undefined;
  if (typeof owner !== "string" || typeof target !== "string" || typeof at !== "string" || !seqOk) {
    logger.error("blocks.event_malformed", new Error(`malformed ${eventType}`), {
      type: eventType,
    });
    return null;
  }
  return {
    kind,
    owner_user_id: owner,
    target_id: target,
    at,
    server_seq: mine ? (seq as number) : null,
  };
}

const applyBlock =
  (deps: RequestBlockApplyDeps, kind: BlockKind, ended: boolean, eventType: string): ApplyHandler =>
  async (data, tx) => {
    const b = pairOf(kind, ended, data, eventType, deps.selfUserId());
    if (!b) return;
    if (ended) await deps.blockRepo.applyEnded(b, tx);
    else await deps.blockRepo.applyActive(b, tx);
  };

/** group.blocked / group.unblocked — the blocker's own. The leave arrives on
 *  its own, as their participant.removed-self, on the membership axis. */
export const applyGroupBlocked = (deps: RequestBlockApplyDeps): ApplyHandler =>
  applyBlock(deps, "GROUP", false, "group.blocked");
export const applyGroupUnblocked = (deps: RequestBlockApplyDeps): ApplyHandler =>
  applyBlock(deps, "GROUP", true, "group.unblocked");

export function registerRequestBlockApplyHandlers(
  engine: SyncEngine,
  deps: RequestBlockApplyDeps,
): void {
  // Note: join-request.* and message-request.accepted are routed through
  // groupsRooms.ts because they manipulate conversation_participants
  // (server-side stores pending participants with acceptance_status='PENDING',
  // approval flips it to 'ACCEPTED', rejection deletes the row). Don't
  // register them here.

  // Blocks (tickets 3173, 3179).
  engine.registerHandler("group.blocked", applyGroupBlocked(deps));
  engine.registerHandler("group.unblocked", applyGroupUnblocked(deps));
}
