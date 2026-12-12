/**
 * Block use cases — a person, a group, a person's calls.
 *
 * A PERSON block left this pattern: it is the account's own
 * sealed record, its doors revoked and its call grant rotated (`blockPerson.ts`),
 * and no server row names the pair. A person's CALLS left it too: the
 * `call-block` record and the ring flags of the doors handed to them
 * (`blockCalls.ts`). The group block below stays a server op.
 *
 * Local-first: each writes this device's intent and its outbox row in one
 * transaction and returns. A block is the state of a pair: a block sets it, an
 * unblock clears it, each as one op under an id of its own, and the server
 * judges the op by what this device knew (`base_seq`, stamped by the outbox when
 * the row is queued): a block another device unblocked since is refused
 * `stale_write`, and this device converges to the server's state. The ack stamps
 * the row with the server's seq (settleBlockAck), a refusal drops the intent
 * (dropRefusedBlock), and the blocks reconcile settles whatever neither reached.
 */

import { generateUUID } from "@/shared/uuid";
import type { LocalDb, Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { BlockKind, BlockPair, BlockRepository } from "@/data/repositories/BlockRepository";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { OWNER_MUST_TRANSFER_OR_DELETE } from "@/core/use-cases/groupState/departureSigning";
import { DomainError } from "@/core/use-cases/messages";
import { blockOpFor, blockPayload, type BlockOp, isUnblockOp, pairOfPayload } from "./blockOps";
import {
  blockPerson,
  blockPersonWithin,
  unblockAndReach,
  type BlockPersonDeps,
  type UnblockResult,
} from "./blockPerson";
import { blockCalls, unblockCalls, type BlockCallsDeps } from "./blockCalls";

const nowIso = (now?: () => Date) => (now?.() ?? new Date()).toISOString();

export interface BlockDeps {
  db: LocalDb;
  blockRepo: BlockRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

interface GroupBlockDeps extends BlockDeps {
  participantRepo: ConversationParticipantRepository;
}

/** The block, inside the caller's transaction: its intent and its outbox row.
 *  false when the pair is already blocked — nothing is written. */
async function blockWithin(
  tx: Tx,
  kind: BlockKind,
  owner: string,
  target: string,
  deps: BlockDeps,
  extra?: (tx: Tx, b: Omit<BlockPair, "server_seq">) => Promise<Record<string, unknown>>,
): Promise<boolean> {
  if (await deps.blockRepo.isStanding(kind, owner, target, tx)) return false;
  const b = { kind, owner_user_id: owner, target_id: target, at: nowIso(deps.now) };
  await deps.blockRepo.addIntent(b, tx);
  const more = extra ? await extra(tx, b) : {};
  const changeId = generateUUID();
  await deps.outbox.enqueue(tx, {
    op: blockOpFor(kind, false),
    idempotency_key: changeId,
    conversation_id: kind === "GROUP" ? target : undefined,
    payload: { ...blockPayload(changeId, b, false), ...more },
  });
  return true;
}

async function block(
  kind: BlockKind,
  owner: string,
  target: string,
  deps: BlockDeps,
  extra?: (tx: Tx, b: Omit<BlockPair, "server_seq">) => Promise<Record<string, unknown>>,
): Promise<boolean> {
  return deps.db.runInTransaction(tx => blockWithin(tx, kind, owner, target, deps, extra));
}

/** Block a person inside a transaction the caller already holds (a
 *  ban and the admin's personal block are two writes of one transaction). The caller ends the
 *  calls with the person once the transaction has committed, when this wrote
 *  the block (`true`). A person block is the account's own record now:
 *  `blockPerson`. */
export async function blockUserWithin(
  tx: Tx,
  input: { blockerUserId: string; blockedUserId: string },
  deps: Pick<BlockPersonDeps, "records" | "doors" | "selfUserId" | "senderKeys">,
): Promise<boolean> {
  if (input.blockerUserId !== deps.selfUserId) throw new DomainError("BLOCKER_NOT_THIS_ACCOUNT");
  return blockPersonWithin(tx, input.blockedUserId, deps);
}

async function unblock(
  kind: BlockKind,
  owner: string,
  target: string,
  deps: BlockDeps,
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    // Nothing stands here: nothing to end, and nothing to send.
    if (!(await deps.blockRepo.isStanding(kind, owner, target, tx))) return;
    const b = { kind, owner_user_id: owner, target_id: target, at: nowIso(deps.now) };
    await deps.blockRepo.endIntent(b, tx);
    const changeId = generateUUID();
    await deps.outbox.enqueue(tx, {
      op: blockOpFor(kind, true),
      idempotency_key: changeId,
      conversation_id: kind === "GROUP" ? target : undefined,
      payload: blockPayload(changeId, b, true),
    });
  });
}

/** Block a person: the `block` record, every door handed to them
 *  revoked, the call grant key rotated — and nothing announced. A 1:1 call with
 *  them that is ringing or live ends here and now. A block that
 *  already stood changes nothing and ends nothing. */
export async function blockUser(
  input: { blockerUserId: string; blockedUserId: string },
  deps: BlockPersonDeps,
): Promise<void> {
  if (input.blockerUserId === input.blockedUserId) throw new DomainError("CANNOT_BLOCK_SELF");
  if (input.blockerUserId !== deps.selfUserId) throw new DomainError("BLOCKER_NOT_THIS_ACCOUNT");
  await blockPerson({ blockedUserId: input.blockedUserId }, deps);
}

export async function unblockUser(
  input: { blockerUserId: string; blockedUserId: string },
  deps: Omit<BlockPersonDeps, "endCallsOnBlock" | "senderKeys">,
): Promise<UnblockResult> {
  if (input.blockerUserId !== deps.selfUserId) throw new DomainError("BLOCKER_NOT_THIS_ACCOUNT");
  return unblockAndReach({ blockedUserId: input.blockedUserId }, deps);
}

/** Block 1:1 calls from a person (messaging unaffected), as the account's own
 *  `call-block` record (`blockCalls.ts`). Open to every tier. A call they placed that is ringing or live ends here and now. A block that already stood ends nothing. */
export async function blockCallsFromUser(
  input: { blockerUserId: string; blockedUserId: string },
  deps: BlockCallsDeps,
): Promise<void> {
  if (input.blockerUserId !== deps.selfUserId) throw new DomainError("BLOCKER_NOT_THIS_ACCOUNT");
  await blockCalls({ blockedUserId: input.blockedUserId }, deps);
}

export async function unblockCallsFromUser(
  input: { blockerUserId: string; blockedUserId: string },
  deps: Omit<BlockCallsDeps, "endCallsOnBlock">,
): Promise<void> {
  if (input.blockerUserId !== deps.selfUserId) throw new DomainError("BLOCKER_NOT_THIS_ACCOUNT");
  await unblockCalls({ blockedUserId: input.blockedUserId }, deps);
}

/**
 * Block a group — an invitation in practice — and leave it, in one
 * transaction: the block, the departure and the op. The member's privacy
 * exceptions are NOT ended here: they wait for the server's word that the
 * member left (the flusher ends them on `membership: "left"`), because a
 * stale leave leaves the member in. The op carries the member row's server_seq as
 * this device holds it, so the server leaves only if the row has not moved
 * since (a return in between is newer than this leave), and says whether it
 * held a row at all. An owner leaves by handing the group over or deleting
 * it, never by blocking it.
 */
export async function blockGroup(
  input: { userId: string; conversationId: string },
  deps: GroupBlockDeps,
): Promise<void> {
  await block("GROUP", input.userId, input.conversationId, deps, async (tx, b) => {
    const row = await tx.get<{ role: string; server_seq: number | null }>(
      `SELECT role, server_seq FROM conversation_participants
       WHERE conversation_id = ? AND user_id = ?`,
      [input.conversationId, input.userId],
    );
    if (row?.role === "OWNER") throw new DomainError(OWNER_MUST_TRANSFER_OR_DELETE);
    await deps.participantRepo.markLeftLocal(input.conversationId, input.userId, b.at, tx);
    // What this device held of its row, for the server's compare-and-set: the
    // seq it saw; its own row the server has not answered yet (pending); or no
    // row at all, when there is nothing it meant to leave.
    const seq = row?.server_seq ?? null;
    return { member_seq: seq, member_pending: !!row && seq === null };
  });
}

export async function unblockGroup(
  input: { userId: string; conversationId: string },
  deps: BlockDeps,
): Promise<void> {
  await unblock("GROUP", input.userId, input.conversationId, deps);
}

/**
 * The server's answer to a block op: where the pair stands now. Settles this
 * device's copy as the live event would, inside the transaction that marks the
 * op SYNCED — the ack arrives first, and the event remains the net when it does
 * not. A block's answer stamps the seq on this device's intent (and brings back
 * nothing the user unblocked since); an unblock's removes a row older than it.
 * "unreadable" when the ack says nothing usable, which the caller reports: the
 * blocks reconcile settles that pair instead.
 */
export async function settleBlockAck(
  op: BlockOp,
  payload: Record<string, unknown>,
  ack: unknown,
  blockRepo: Pick<BlockRepository, "stampOwn" | "applyEnded">,
  tx: Tx,
): Promise<"settled" | "unreadable"> {
  const b = pairOfPayload(op, payload);
  const a = ack as { state?: unknown; server_seq?: unknown } | null | undefined;
  const seq = a?.server_seq;
  const state = a?.state;
  if (!b || typeof seq !== "number") return "unreadable";
  // The ack's state is the op's own: a block answers `active`, an unblock `ended`.
  if (state !== (isUnblockOp(op) ? "ended" : "active")) return "unreadable";
  const settled = { ...b, server_seq: seq };
  if (isUnblockOp(op)) await blockRepo.applyEnded(settled, tx);
  else await blockRepo.stampOwn(settled, tx);
  return "settled";
}

/**
 * A block op that failed: its intent goes only when the server refused it for
 * good (the row is terminal). One that merely ran out of attempts is sent again
 * on the next boot, so its intent stays — "refused" and "parked until the next
 * boot" are two facts, and the screen must not flip between them.
 * Reads the payload back from the op's own outbox row (the failure notice
 * carries only its id). Throws, with what was missing, when the row or its
 * payload cannot say which pair it named.
 */
export async function dropRefusedBlock(
  op: BlockOp,
  outboxId: string,
  deps: Pick<BlockDeps, "db" | "blockRepo" | "outbox">,
): Promise<"dropped" | "parked"> {
  const row = await deps.outbox.findById(outboxId);
  if (!row) throw new Error(`refused ${op}: outbox row ${outboxId} is gone`);
  if (row.terminal !== 1) return "parked";
  const b = pairOfPayload(op, JSON.parse(row.payload) as Record<string, unknown>);
  if (!b) throw new Error(`refused ${op}: outbox row ${outboxId} names no block pair`);
  // A block refused takes its intent back; an unblock refused has no row to
  // take back (it went when the user unblocked) — the reconcile that follows
  // brings the pair to what the server holds.
  if (!isUnblockOp(op)) await deps.db.runInTransaction(tx => deps.blockRepo.dropIntent(b, tx));
  return "dropped";
}

/** The block.group ack's word on the member, three facts kept apart: they
 *  left in this change; they are still in (the row had moved since this device
 *  saw it, so the leave was stale); or they are not a member at all (already
 *  out, invitation gone). A retry is answered what the change's own commit
 *  said, so a member who came back since is still "left".
 *  Null when the ack does not say. */
type GroupBlockMembership = "left" | "still_in" | "not_member";

const MEMBERSHIPS: readonly GroupBlockMembership[] = ["left", "still_in", "not_member"];

export function groupBlockMembership(ack: unknown): GroupBlockMembership | null {
  const m = (ack as { membership?: unknown } | null | undefined)?.membership;
  return MEMBERSHIPS.find(x => x === m) ?? null;
}

/** Emitted when a group was blocked but its leave was stale: the user is still
 *  in the group, and the device must say so rather than show it left. */
export const GROUP_BLOCK_KEPT_MEMBERSHIP = "group_block_kept_membership";

export { isBlockOp } from "./blockOps";
