/**
 * rollbackFailedGroupConversation — compensation for a GROUP whose server-side
 * creation was permanently rejected (sibling of
 * rollbackFailedDirectConversation).
 *
 * When `conversation.create-group` is rejected with a non-retryable business
 * code (TIER_GATE: a Free user tried to create a public group, a 2nd private
 * group, or a group over the 5-member cap — enforced in
 * serverless/conversation-create-group/function.go), the group was never created
 * on the server. But the client optimistically inserted a local conversation +
 * the OWNER row + the PENDING invited members. That orphaned local-only state is
 * exactly the divergence the local-first architecture forbids: a "phantom group"
 * the user sees and can act on (invite/cancel) while the server returns
 * "not a participant" for every op — leaving invites that can neither send nor
 * cancel.
 *
 * This removes the never-synced local state so the local DB again projects only
 * what the server accepts. Guarded on `server_seq IS NULL` (never acknowledged)
 * AND `conversation_type = 'GROUP'` so it can NEVER delete a real, synced group.
 *
 * A PRIVATE GROUP is its log, and none of its rows carries a server_seq, so the guard
 * there is the log's: only a group whose genesis never landed on this device (`group_logs`
 * holds no tail) is taken back, with everything the device holds of its log (`forget`). Its
 * create is the write loop's `grp.log-append`, refused for good (`GroupLogWriter.onFailed`).
 *
 * A ROOM refused for good (room-create: the group holds the most rooms it can) is the same
 * phantom one level down: its own CHANNEL conversation, its row in `group_rooms`, its members,
 * what was typed into it. It is taken back here too, under the same guard (`server_seq IS NULL`,
 * never acknowledged), by `rollbackRefusedRoomCreate`.
 *
 * Raw SQL is deliberate: a cross-table cleanup of a single failed optimistic
 * write, not a domain mutation that maps to one repository.
 */

import { dropMessageRanges } from "@/data/repositories/messageRanges";
import type { LocalDb } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  releaseUnsentFilesOfConversation,
  type UnsentFilesOutbox,
} from "@/core/use-cases/attachments/attachmentClaim";
import { logger } from "@/infrastructure/logger";
import type { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { ERASURE_CHECKPOINT_OWED } from "@/infrastructure/db/erasureCheckpoint";

export interface RollbackFailedGroupConversationDeps {
  db: Pick<LocalDb, "runInTransaction">;
  outbox: Pick<OutboxRepository, "deleteByConversationId"> & UnsentFilesOutbox;
  /** A private group's log rows (`forget`): its create was refused before any entry landed. */
  groupLog: Pick<GroupLogStore, "forget">;
}

export async function rollbackFailedGroupConversation(
  conversationId: string,
  deps: RollbackFailedGroupConversationDeps,
): Promise<boolean> {
  if (!conversationId) return false;

  return deps.db.runInTransaction(async tx => {
    // Guard: only ever roll back a GROUP the server never acknowledged
    // (server_seq IS NULL). A synced group carries a server_seq, so this can
    // never touch a real group.
    const conv = await tx.get<{ conversation_type: string }>(
      `SELECT conversation_type FROM conversations
        WHERE conversation_id = ? AND server_seq IS NULL AND conversation_type IN ('GROUP', 'CHANNEL')`,
      [conversationId],
    );
    if (!conv) {
      logger.warn("conversation.rollback_skipped_not_local_group", { conversationId });
      return false;
    }
    // A private group: its genesis landed here once its log holds a tail, and then it exists.
    const log = await tx.get<{ tail_rev: number | null }>(
      `SELECT tail_rev FROM group_logs WHERE conversation_id = ?`,
      [conversationId],
    );
    if (log && log.tail_rev !== null) {
      logger.warn("conversation.rollback_skipped_log_landed", { conversationId });
      return false;
    }

    // Drop still-unsynced outbox rows first (the create-group op itself + any
    // participant.add invites enqueued into this phantom group) so nothing tries
    // to sync into the conversation we are about to delete.
    // A file message in it still on its way ends unsent: its job's claims are released.
    await releaseUnsentFilesOfConversation(conversationId, tx, deps.outbox);
    await deps.outbox.deleteByConversationId(conversationId, tx);

    // Message-keyed child rows first (a group may have an optimistic first
    // message with attachments before the create failed).
    await tx.execute(
      `DELETE FROM message_attachments WHERE message_id IN
         (SELECT message_id FROM messages WHERE conversation_id = ?)`,
      [conversationId],
    );
    await tx.execute(
      `DELETE FROM message_reactions WHERE message_id IN
         (SELECT message_id FROM messages WHERE conversation_id = ?)`,
      [conversationId],
    );
    await tx.execute(`DELETE FROM message_receipts WHERE conversation_id = ?`, [conversationId]);
    // The open verdicts of these rows go with them (migration 0060).
    await tx.execute(
      `DELETE FROM message_open_state
        WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)`,
      [conversationId],
    );
    // A conversation that never existed on the server holds nothing.
    await dropMessageRanges(tx, conversationId);
    await tx.execute(`DELETE FROM messages WHERE conversation_id = ?`, [conversationId]);
    // Their earlier page images stay in the WAL until a checkpoint:
    // owed by this commit, durably.
    tx.emit(ERASURE_CHECKPOINT_OWED);

    // Group-specific: child rooms of this phantom group.
    await tx.execute(`DELETE FROM group_rooms WHERE parent_group_id = ?`, [conversationId]);
    // A room: its own row, and its group's room list is told it is gone.
    if (conv.conversation_type === "CHANNEL") {
      const room = await tx.get<{ parent_group_id: string }>(
        `SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?`,
        [conversationId],
      );
      await tx.execute(`DELETE FROM group_rooms WHERE conversation_id = ?`, [conversationId]);
      if (room) tx.emit(`rooms_changed:${room.parent_group_id}`);
    }

    // The v2 chain and any sender key minted against it. The
    // genesis link is written in the creation transaction and travels inside
    // `conversation.create-group`, so a create the server rejected leaves a
    // chain for a group that exists nowhere else. Left behind, it would make a
    // later group reusing this id — or a re-create after the rollback — look
    // like it already had a history, and a sender key bound to a head no other
    // member can verify is refused by every recipient.
    await tx.execute(`DELETE FROM group_state_links WHERE conversation_id = ?`, [conversationId]);
    await tx.execute(`DELETE FROM sender_keys WHERE conversation_id = ?`, [conversationId]);
    // And the record of who holds them (migration 0058): a re-created group
    // reusing this id would otherwise believe its members already had a key.
    await tx.execute(`DELETE FROM sender_key_recipients WHERE conversation_id = ?`, [
      conversationId,
    ]);
    // And what its copies entitled, and the wants of it answered (local 0330).
    await tx.execute(`DELETE FROM group_copy_key_entitlements WHERE conversation_id = ?`, [
      conversationId,
    ]);
    await tx.execute(`DELETE FROM group_key_want_answers WHERE conversation_id = ?`, [
      conversationId,
    ]);
    // A public group's archive key, minted with it — or by a first
    // message sent before the server answered — and the binding naming it.
    await tx.execute(`DELETE FROM archive_keys WHERE conversation_id = ?`, [conversationId]);
    await tx.execute(`DELETE FROM archive_key_binding WHERE conversation_id = ?`, [conversationId]);
    await tx.execute(`DELETE FROM archive_key_links_out WHERE conversation_id = ?`, [
      conversationId,
    ]);
    await tx.execute(`DELETE FROM group_cards_out WHERE conversation_id = ?`, [conversationId]);
    // A private group's log as this device began it: its state, secrets, overlay and
    // invitations, and a rotation marked for its chain.
    await deps.groupLog.forget(conversationId, tx);
    await tx.execute(`DELETE FROM sender_key_rotation_owed WHERE conversation_id = ?`, [
      conversationId,
    ]);

    await tx.execute(`DELETE FROM conversation_participants WHERE conversation_id = ?`, [
      conversationId,
    ]);
    await tx.execute(`DELETE FROM conversations WHERE conversation_id = ?`, [conversationId]);

    tx.emit(`conversations_changed`, { conversationId });
    tx.emit(`messages_changed:${conversationId}`, {});
    // The conversation's own topics: its participants' (an open chat of it
    // finds this account no longer a member and leaves, instead of staying on
    // a conversation that no longer exists) and its own (whatever draws it
    // reads it again and finds nothing).
    tx.emit(`conversation_meta_changed:${conversationId}`);
    tx.emit(`participants_changed:${conversationId}`);
    logger.info("conversation.rolled_back_failed_group", { conversationId });
    return true;
  });
}
