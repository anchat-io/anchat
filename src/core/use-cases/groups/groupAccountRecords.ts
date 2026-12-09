/**
 * The three things a private group used to keep for this account on a server that read
 * them, written as the account's own sealed records:
 *
 *  - `group-seen:<conversation>`   the seen cursors of mentions and reactions (also of a DM:
 *                                   the kind is a protocol constant, the name only history);
 *  - `group-block:<conversation>`  this account blocked the group;
 *  - `group-exempt:<conversation>` this account's exceptions inside the group.
 *
 * Each is ONE `records.put` in the caller's transaction: the record, its projection (the
 * participant row's cursors, `group_blocks`, `conversation_privacy_exceptions`) and the
 * queued put land together or not at all (`recordProjections.ts`). Nothing here reaches a
 * server function of a group: the put is the account's record op, whose blob nobody else
 * can open.
 */

import type { Tx } from "@/infrastructure/db";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import type {
  GroupBlockBody,
  GroupExemptBody,
  GroupSeenBody,
} from "@/data/crypto/v2/accountRecord";

export interface GroupAccountRecordDeps {
  records: AccountRecords;
}

const TOMBSTONE = { deleted: true } as const;

const laterOf = (a: string | null, b: string | null): string | null =>
  a === null ? b : b === null ? a : a >= b ? a : b;

/**
 * Advance the seen cursors of a conversation that exists on devices only. A cursor only moves forward: what the record already
 * holds is kept when the new instant is older, and a call that moves nothing writes nothing
 * (a chat scrolling past a hundred mentions queues one put per advance, never a rewrite).
 */
export async function advanceConversationSeen(
  deps: GroupAccountRecordDeps,
  input: { conversationId: string; mentionAt?: string | null; reactionAt?: string | null },
  tx: Tx,
): Promise<boolean> {
  const held = (await deps.records.read(
    "group-seen",
    input.conversationId,
    tx,
  )) as GroupSeenBody | null;
  const next: GroupSeenBody = {
    mention_at: laterOf(held?.mention_at ?? null, input.mentionAt ?? null),
    reaction_at: laterOf(held?.reaction_at ?? null, input.reactionAt ?? null),
  };
  if (held && held.mention_at === next.mention_at && held.reaction_at === next.reaction_at) {
    return false;
  }
  if (!held && next.mention_at === null && next.reaction_at === null) return false;
  await deps.records.put("group-seen", input.conversationId, next, tx);
  return true;
}

/** Block (or unblock) a group. The name is kept so Settings can show it on any device. */
export async function setGroupBlockRecord(
  deps: GroupAccountRecordDeps,
  input: { conversationId: string; blocked: boolean; name?: string | null },
  tx: Tx,
): Promise<void> {
  if (!input.blocked) {
    await deps.records.put("group-block", input.conversationId, TOMBSTONE, tx);
    return;
  }
  const body: GroupBlockBody = { blocked: true };
  if (input.name) body.name = input.name;
  await deps.records.put("group-block", input.conversationId, body, tx);
}

/**
 * This account's exceptions of a group, whole: a row with every flag off is deleted as a
 * tombstone, so the record lists exactly the groups where the account gave something up.
 * `setAt` is the moment of the decision, the one a `group.exempt` deposit carries too.
 */
export async function setGroupExemptRecord(
  deps: GroupAccountRecordDeps,
  input: {
    conversationId: string;
    ghostTrail: boolean;
    walletCloak: boolean;
    voiceMask: boolean;
    setAt: number;
  },
  tx: Tx,
): Promise<void> {
  if (!input.ghostTrail && !input.walletCloak && !input.voiceMask) {
    await deps.records.put("group-exempt", input.conversationId, TOMBSTONE, tx);
    return;
  }
  const body: GroupExemptBody = {
    ghost_trail: input.ghostTrail,
    wallet_cloak: input.walletCloak,
    voice_mask: input.voiceMask,
    set_at: input.setAt,
  };
  await deps.records.put("group-exempt", input.conversationId, body, tx);
}
