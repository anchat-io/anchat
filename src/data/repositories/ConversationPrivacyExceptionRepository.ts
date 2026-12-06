/**
 * ConversationPrivacyExceptionRepository — per-conversation exceptions to Ghost
 * Trail and Voice Mask and Wallet Cloak.
 *
 * Per-user private state keyed (conversation_id, user_id), the same shape as
 * conversation_mutes / conversation_pins / conversation_backgrounds, syncing on
 * the private `user/<uid>/feed` topic rather than `conversation/<id>`. That
 * privacy matters more here than it does for a background: the other party must
 * never learn an exception exists. They see read receipts and a name in the
 * member list exactly as they would from someone who never had Ghost Trail on.
 *
 * A row with EVERY flag off is deleted, never stored as zeros. The table is
 * therefore a list of exactly the conversations where the user has given
 * something up — which is what the settings screens read, and what makes
 * "where am I exposed?" answerable at a glance. `clearIfEmpty` is where that
 * invariant is enforced, so no caller has to remember it.
 */

import type { Tx } from "@/infrastructure/db";

export interface ConversationPrivacyExceptionRow {
  conversation_id: string;
  user_id: string;
  /** Lifts seen-by, mentions and member-list hiding. Never presence. */
  ghost_trail_exempt: number;
  voice_mask_exempt: number;
  /** Lets the other person of this DIRECT chat see your address. */
  wallet_cloak_exempt: number;
  updated_at: string;
  server_seq?: number | null;
  /** The seq the member's participant row stood at when the exception was
   *  written — the membership it belongs to. A leave ends only
   *  the exceptions at or before its own seq. Absent on a local write: taken
   *  from the member's current row. */
  member_seq?: number | null;
}

/** A contact record's `exempt`: this account's own exceptions of one DM. */
export interface OwnExempt {
  ghost_trail: boolean;
  wallet_cloak: boolean;
  voice_mask: boolean;
  set_at: number;
}

/** One exception flag, as a writer names it. */
export type PrivacyExceptionFlag = "ghostTrailExempt" | "voiceMaskExempt" | "walletCloakExempt";

/** The column each flag lives in. */
export const EXCEPTION_FLAG_COLUMN = {
  ghostTrailExempt: "ghost_trail_exempt",
  voiceMaskExempt: "voice_mask_exempt",
  walletCloakExempt: "wallet_cloak_exempt",
} as const satisfies Record<PrivacyExceptionFlag, keyof ConversationPrivacyExceptionRow>;

/** The ops by which this device ends one of its own memberships. */
const MEMBERSHIP_ENDING_OPS = [
  "participant.remove",
  "conversation.delete",
  "conversation.transfer-owner",
  "block.group",
] as const;

/**
 * No op that ends this membership is still on its way. A removal names
 * the member it removes, so it matches on its target — an admin removing someone
 * else must not hold back the admin's own exception; the others act on the sender.
 *
 * While one is pending, a leave on the device is only optimistic: the server can
 * still refuse it and the membership comes back, but a deleted exception row does
 * not. Correlated on the exception row being deleted. The confirmation — the op
 * reaching SYNCED — runs the cleanup itself (endExceptionsAfterConfirmedOp), so
 * waiting here never leaves an exception behind. FAILED rows that are not
 * terminal are revived on boot, so they still count as on their way.
 */
const NO_PENDING_LEAVE = `NOT EXISTS (
  SELECT 1 FROM outbox o
  WHERE o.conversation_id = conversation_privacy_exceptions.conversation_id
    AND (o.status IN ('PENDING', 'INFLIGHT') OR (o.status = 'FAILED' AND o.terminal = 0))
    AND (
      (o.op = 'participant.remove'
        AND json_extract(o.payload, '$.target_user_id') = conversation_privacy_exceptions.user_id)
      OR (o.op IN ('conversation.delete', 'conversation.transfer-owner', 'block.group')
        AND o.user_id = conversation_privacy_exceptions.user_id)
    )
)`;

/**
 * A privacy exception ends with the membership it belongs to.
 *
 * These two look at what the rows SAY once a sync write has landed, not at
 * whether that write changed anything, so they are idempotent and do not care
 * about delivery order. That matters: every removal reaches a device twice with
 * the same seq (the conversation topic and the member's feed), and the second
 * copy changes no row while the cleanup still has to hold. The Ghost Trail flag
 * other members see is cleared with the exception row, because a rejoin reuses
 * the participant row and would otherwise carry it back.
 *
 * Only for server-confirmed state — sync apply paths and server reconciles. An
 * optimistic local leave can still be refused and rolled back, and a deleted
 * exception row is not rolled back with it: nothing re-sends it, so it would
 * stay live on the server while the device could no longer list or revoke it.
 */
export async function endExceptionsOfLeftMember(
  tx: Tx,
  conversationId: string,
  userId: string,
): Promise<void> {
  const flag = await tx.execute(
    `UPDATE conversation_participants SET ghost_trail_exempt = 0
     WHERE conversation_id = ? AND user_id = ? AND left_at IS NOT NULL AND ghost_trail_exempt != 0`,
    [conversationId, userId],
  );
  // Only the exceptions of the membership that left — written at or before
  // the leave's seq: one given after a return this device has not heard of
  // yet belongs to the membership since, and stays.
  const rows = await tx.execute(
    `DELETE FROM conversation_privacy_exceptions
     WHERE conversation_id = ? AND user_id = ?
       AND member_seq <= (SELECT COALESCE(server_seq, 0) FROM conversation_participants
                          WHERE conversation_id = ? AND user_id = ? AND left_at IS NOT NULL)
       AND ${NO_PENDING_LEAVE}`,
    [conversationId, userId, conversationId, userId],
  );
  if (flag.rowsAffected > 0) tx.emit(`participants_changed:${conversationId}`);
  if (rows.rowsAffected > 0) tx.emit(`conversations_changed`, { conversationId });
}

/** A deleted conversation takes every member's exceptions with it. Same rules as above. */
export async function endExceptionsOfDeletedConversation(
  tx: Tx,
  conversationId: string,
): Promise<void> {
  const deleted = `EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND status = 'DELETED')`;
  const flag = await tx.execute(
    `UPDATE conversation_participants SET ghost_trail_exempt = 0
     WHERE conversation_id = ? AND ghost_trail_exempt != 0 AND ${deleted}`,
    [conversationId, conversationId],
  );
  const rows = await tx.execute(
    `DELETE FROM conversation_privacy_exceptions
     WHERE conversation_id = ? AND ${deleted} AND ${NO_PENDING_LEAVE}`,
    [conversationId, conversationId],
  );
  if (flag.rowsAffected > 0) tx.emit(`participants_changed:${conversationId}`);
  if (rows.rowsAffected > 0) tx.emit(`conversations_changed`, { conversationId });
}

/** Whether an op ends one of this device's own memberships. */
export function endsMembership(op: string): boolean {
  return (MEMBERSHIP_ENDING_OPS as readonly string[]).includes(op);
}

/**
 * The server confirmed an op that ends a membership (the outbox row is SYNCED):
 * whatever exceptions waited on it end now. State-based like the two above, so a
 * refused or no-op removal still changes nothing.
 */
export async function endExceptionsAfterConfirmedOp(
  tx: Tx,
  op: string,
  payload: Record<string, unknown>,
  userId: string | null,
): Promise<void> {
  if (!endsMembership(op)) return;
  const conversationId = payload.conversation_id as string | undefined;
  const member =
    op === "participant.remove" ? (payload.target_user_id as string | undefined) : userId;
  if (!conversationId) return;
  if (member) await endExceptionsOfLeftMember(tx, conversationId, member);
  if (op === "conversation.delete") await endExceptionsOfDeletedConversation(tx, conversationId);
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

const UPSERT = `INSERT INTO conversation_privacy_exceptions
    (conversation_id, user_id, ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt, updated_at, server_seq,
     member_seq)
   VALUES (?, ?, ?, ?, ?, ?, ?,
     COALESCE(?, (SELECT COALESCE(server_seq, 0) FROM conversation_participants
                  WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL), 0))
   ON CONFLICT(conversation_id, user_id) DO UPDATE SET
     ghost_trail_exempt = excluded.ghost_trail_exempt,
     voice_mask_exempt = excluded.voice_mask_exempt,
     wallet_cloak_exempt = excluded.wallet_cloak_exempt,
     updated_at = excluded.updated_at,
     server_seq = COALESCE(excluded.server_seq, conversation_privacy_exceptions.server_seq),
     member_seq = excluded.member_seq`;

export class ConversationPrivacyExceptionRepository {
  constructor(private readonly db: DbHandle) {}

  async findByConvAndUser(
    conversationId: string,
    userId: string,
  ): Promise<ConversationPrivacyExceptionRow | null> {
    return this.db.get<ConversationPrivacyExceptionRow>(
      `SELECT * FROM conversation_privacy_exceptions WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
  }

  /**
   * The exception that governs a conversation — for a room, its GROUP's.
   *
   * A room is its own CHANNEL conversation, so a lookup by its id found nothing
   * and an exception granted on the group stopped at General, the one place
   * inside a group where people are least likely to be talking. The group is the
   * unit of the decision: it covers General and every room, including rooms made
   * later, and the member-list half of Ghost Trail could never be granted per
   * room anyway, since the member list belongs to the group.
   *
   * A room is therefore never consulted on its own behalf. `group_rooms` names
   * the owner; the COALESCE leaves a direct chat or a group asking for itself.
   *
   * Used by the Voice Mask snapshot, whose decision never leaves the device and
   * so has no server to inherit from. Ghost Trail needs no equivalent here: its
   * viewer-side filters read `conversation_participants.ghost_trail_exempt`,
   * which the server already projects onto every room of the group.
   */
  async findGoverning(
    conversationId: string,
    userId: string,
  ): Promise<ConversationPrivacyExceptionRow | null> {
    return this.db.get<ConversationPrivacyExceptionRow>(
      `SELECT * FROM conversation_privacy_exceptions
       WHERE user_id = ?
         AND conversation_id = COALESCE(
           (SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?), ?)`,
      [userId, conversationId, conversationId],
    );
  }

  /** Every conversation this user has excepted — the settings screens' source. */
  /**
   * `fresh` reads on the WRITE connection. Required after this device's own
   * write and nowhere else: the read connection does not guarantee
   * read-your-own-write, so a reload issued straight after a commit
   * can still return the pre-write rows — the exception would look like it had
   * not been saved, and turn up only later when an unrelated event forced
   * another read.
   */
  async listForUser(userId: string, fresh = false): Promise<ConversationPrivacyExceptionRow[]> {
    const sql = `SELECT * FROM conversation_privacy_exceptions WHERE user_id = ? ORDER BY updated_at DESC`;
    return fresh
      ? this.db.getAllFresh<ConversationPrivacyExceptionRow>(sql, [userId])
      : this.db.getAll<ConversationPrivacyExceptionRow>(sql, [userId]);
  }

  /** The stored row, read inside the writer's transaction so a merge sees what it replaces. */
  async findInTx(
    conversationId: string,
    userId: string,
    tx: Tx,
  ): Promise<ConversationPrivacyExceptionRow | null> {
    return tx.get<ConversationPrivacyExceptionRow>(
      `SELECT * FROM conversation_privacy_exceptions WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
  }

  /**
   * How far this device had read the user's feed when a decision is made: the
   * position a GRANT is judged from. The server keeps the last
   * decision on every flag at its feed seq and refuses a grant when another
   * device decided above this number — the grant did not know of it.
   *
   * Read inside the decision's own transaction, so the number is fixed with the
   * decision and travels unchanged through every outbox retry. `0` is a real
   * answer — a device that has read nothing of the feed — not a missing one.
   */
  async feedPositionIn(userId: string, tx: Tx): Promise<number> {
    const row = await tx.get<{ last_seq: number }>(
      `SELECT last_seq FROM local_sync_state WHERE topic = ?`,
      [`user/${userId}/feed`],
    );
    return row?.last_seq ?? 0;
  }

  async upsertLocal(row: ConversationPrivacyExceptionRow, tx: Tx): Promise<void> {
    await this.write(row, tx);
  }

  async upsertFromSync(row: ConversationPrivacyExceptionRow, tx: Tx): Promise<void> {
    await this.write(row, tx);
  }

  /**
   * This account's own exceptions of a DM, as its contact record's `exempt` states them.
   * The record is the truth for all three flags, so the row is written from it
   * whole — never one flag over what the row held — and its time is the record's `set_at`.
   *
   * One writer shape for both paths: the use case that changes a flag on this device
   * (`setGhostTrailExempt`, `setVoiceMaskExempt`, `setWalletCloakExempt`) and the record
   * projection that lays the same record on the account's other devices
   * (`recordProjections.ts`). A DM has no server row, so the stored `server_seq` is kept
   * as it stands (the upsert's COALESCE).
   */
  async writeOwnExempt(
    conversationId: string,
    userId: string,
    exempt: OwnExempt,
    tx: Tx,
  ): Promise<void> {
    await this.write(
      {
        conversation_id: conversationId,
        user_id: userId,
        ghost_trail_exempt: exempt.ghost_trail ? 1 : 0,
        voice_mask_exempt: exempt.voice_mask ? 1 : 0,
        wallet_cloak_exempt: exempt.wallet_cloak ? 1 : 0,
        updated_at: new Date(exempt.set_at).toISOString(),
        server_seq: null,
      },
      tx,
    );
  }

  async deleteLocal(conversationId: string, userId: string, tx: Tx): Promise<void> {
    await this.remove(conversationId, userId, tx);
  }

  async deleteFromSync(conversationId: string, userId: string, tx: Tx): Promise<void> {
    await this.remove(conversationId, userId, tx);
  }

  /**
   * Write, or delete when nothing is left excepted.
   *
   * Storing 0/0 would work, but it would leave rows in a table whose whole
   * purpose is to enumerate where protection has been lifted — and a screen
   * listing conversations with no exception on them is worse than useless when
   * the question being asked is a security one.
   */
  private async write(row: ConversationPrivacyExceptionRow, tx: Tx): Promise<void> {
    if (!row.ghost_trail_exempt && !row.voice_mask_exempt && !row.wallet_cloak_exempt) {
      await this.remove(row.conversation_id, row.user_id, tx);
      return;
    }
    await tx.execute(UPSERT, [
      row.conversation_id,
      row.user_id,
      row.ghost_trail_exempt ? 1 : 0,
      row.voice_mask_exempt ? 1 : 0,
      row.wallet_cloak_exempt ? 1 : 0,
      row.updated_at,
      row.server_seq ?? null,
      row.member_seq ?? null,
      row.conversation_id,
      row.user_id,
    ]);
    tx.emit(`conversations_changed`, { conversationId: row.conversation_id });
  }

  private async remove(conversationId: string, userId: string, tx: Tx): Promise<void> {
    await tx.execute(
      `DELETE FROM conversation_privacy_exceptions WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
    tx.emit(`conversations_changed`, { conversationId });
  }
}
