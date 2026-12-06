/**
 * The rotation a private group's sender keys owe: when this
 * device applies a departure, a co-member's device revocation (`keys` with a shrunk roster), a
 * correction or a restate, or blocks a co-member, its own chain in the group AND in each of the
 * group's rooms is marked; the next send there mints a new epoch whatever the key's age, and
 * that mint clears the mark (`SenderKeyStore.rotateOwn`). Sending stays fail-closed: the mint
 * happens in the send's own transaction, so nothing is sealed under the old key after the mark.
 */
import type { Tx } from "@/infrastructure/db";
import type { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { logger } from "@/infrastructure/logger";

/** Mark the group's own chains (the group and its rooms) for rotation at the next send. */
export async function markGroupSenderKeysForRotation(
  tx: Tx,
  keys: Pick<SenderKeyRepository, "markRotationOwed">,
  groupConversationId: string,
  reason: string,
  atMs: number,
): Promise<number> {
  const rooms = await tx.getAll<{ conversation_id: string }>(
    `SELECT conversation_id FROM group_rooms WHERE parent_group_id = ?`,
    [groupConversationId],
  );
  const ids = [groupConversationId, ...rooms.map(r => r.conversation_id)];
  for (const id of ids) await keys.markRotationOwed(id, reason, atMs, tx);
  logger.info("groupCrypto.rotation_owed", {
    conversationId: groupConversationId,
    reason,
    chains: ids.length,
  });
  return ids.length;
}

/** Every private group this account shares with `peer` rotates at its next send. */
export async function markSharedPrivateGroupsForRotation(
  tx: Tx,
  keys: Pick<SenderKeyRepository, "markRotationOwed">,
  selfUserId: string,
  peer: string,
  atMs: number,
): Promise<number> {
  const groups = await tx.getAll<{ conversation_id: string }>(
    `SELECT c.conversation_id FROM conversations c
       JOIN conversation_participants me ON me.conversation_id = c.conversation_id
            AND me.user_id = ? AND me.left_at IS NULL
       JOIN conversation_participants them ON them.conversation_id = c.conversation_id
            AND them.user_id = ? AND them.left_at IS NULL
      WHERE c.conversation_type = 'GROUP' AND c.crypto_model = 'sender-keys'
        AND c.status != 'DELETED'`,
    [selfUserId, peer],
  );
  for (const g of groups) {
    await markGroupSenderKeysForRotation(tx, keys, g.conversation_id, "block", atMs);
  }
  return groups.length;
}
