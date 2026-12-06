/**
 * The block ops on the wire, and the pair each one names. One
 * place reads an op back into its pair — the ack, a refusal and the reconcile's
 * "is this still on its way" all need the same answer, and three readings would
 * drift.
 *
 * An op carries `change_id`, its own id (fresh for every block and every
 * unblock: the key of its record on the server and of its outbox row), and the
 * pair it changes. A block has no identity beyond its pair; what stops a late
 * op from undoing a later one is the server's judgement of its `base_seq`
 * (outboxVersion.ts).
 */

import type { BlockPair, BlockKind } from "@/data/repositories/BlockRepository";

/** The server ops of the blocks that are still server rows: a group's. A
 *  PERSON block is no server op (the account's own record,
 *  `blockPerson.ts`), nor a person's calls (the `call-block`
 *  record and the door ring flags, `blockCalls.ts`); their ops are gone with
 *  their functions. */
const BLOCK_OPS = {
  "block.group": { kind: "GROUP", end: false },
  "block.group-remove": { kind: "GROUP", end: true },
} as const satisfies Record<string, { kind: BlockKind; end: boolean }>;

export type BlockOp = keyof typeof BLOCK_OPS;

export const BLOCK_OP_NAMES = Object.keys(BLOCK_OPS) as BlockOp[];

export function isBlockOp(op: string): op is BlockOp {
  return op in BLOCK_OPS;
}

/** The op that makes (end=false) or ends (end=true) a pair's block of `kind`. */
export function blockOpFor(kind: BlockKind, end: boolean): BlockOp {
  const op = BLOCK_OP_NAMES.find(o => BLOCK_OPS[o].kind === kind && BLOCK_OPS[o].end === end);
  if (!op) throw new Error(`no block op for ${kind} end=${end}`);
  return op;
}

/** Whether `op` ends a block (an unblock). */
export function isUnblockOp(op: BlockOp): boolean {
  return BLOCK_OPS[op].end;
}

/** The payload an op carries for a pair. Group blocks name their owner
 *  `user_id` and their group `conversation_id`; the others name a blocker and
 *  the person blocked. `base_seq` is stamped by the outbox at enqueue. */
export function blockPayload(
  changeId: string,
  b: Omit<BlockPair, "server_seq">,
  end: boolean,
): Record<string, unknown> {
  const when = end ? { ended_at: b.at } : { blocked_at: b.at };
  if (b.kind === "GROUP") {
    return { change_id: changeId, user_id: b.owner_user_id, conversation_id: b.target_id, ...when };
  }
  return {
    change_id: changeId,
    blocker_user_id: b.owner_user_id,
    blocked_user_id: b.target_id,
    ...when,
  };
}

/** The pair an op's payload names, or null when it does not name one — a
 *  malformed payload is said, not guessed at. */
export function pairOfPayload(
  op: BlockOp,
  payload: Record<string, unknown>,
): Omit<BlockPair, "server_seq"> | null {
  const { kind, end } = BLOCK_OPS[op];
  const owner = kind === "GROUP" ? payload.user_id : payload.blocker_user_id;
  const target = kind === "GROUP" ? payload.conversation_id : payload.blocked_user_id;
  const at = end ? payload.ended_at : payload.blocked_at;
  if (typeof owner !== "string" || typeof target !== "string") return null;
  if (typeof at !== "string") return null;
  return { kind, owner_user_id: owner, target_id: target, at };
}

/** Why the server refused contact for good (`oh.AckBlocked`):
 *  this user's own block of the person, or the person's block of this user. */
export const BLOCKED_BY_YOU = "BLOCKED_BY_YOU";
export const BLOCKED_BY_THEM = "BLOCKED_BY_THEM";

/** Why join-request-create refused for good, its cause being the group's ban of the
 *  requester. The name says nothing of the cause: a ban is never told
 *  to the banned party. */
export const JOIN_REQUEST_NOT_ACCEPTED = "join_request_not_accepted";
