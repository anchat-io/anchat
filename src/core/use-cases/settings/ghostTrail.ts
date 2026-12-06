/**
 * Ghost Trail on this device: ONE flag, one predicate.
 *
 * The flag is this account's own `users.ghost_trail_enabled`: the one the
 * switch writes (`toggleIncognito`, in the same transaction as its outbox rows),
 * and the one every sibling device lays from the account's own profile. Read
 * receipts used to follow a second column of `user_settings`, a receipts switch
 * the same tap wrote in a second transaction; a kill between the two left
 * Ghost Trail on with receipts going out, and nothing coupled them again. There
 * is no read-receipts switch in the product, so that column has no owner and is
 * gone (migration 0351).
 *
 * Hidden in a conversation is the server's rule (oramahost/ghosttrail.go): Ghost
 * Trail on and no exception for the conversation's group. The exception is read
 * from this account's OWN exception row, not from its participant row: the row is
 * laid on every device of the account from the contact / `group-exempt` record (a
 * DM, a private group) or the feed (a public group), while the participant flag of
 * self is only ever the server's echo of a public group's grant. A room asks for
 * its group, the unit of the decision.
 */

import type { Tx } from "@/infrastructure/db";

/** This account's Ghost Trail, as its own row holds it. No row: never turned on. */
export async function ownGhostTrailOn(tx: Pick<Tx, "get">, userId: string): Promise<boolean> {
  const row = await tx.get<{ ghost_trail_enabled: number }>(
    `SELECT ghost_trail_enabled FROM users WHERE user_id = ?`,
    [userId],
  );
  return row?.ghost_trail_enabled === 1;
}

/** Ghost Trail on, and no exception of this account for the conversation's group. */
export async function selfHiddenIn(
  tx: Pick<Tx, "get">,
  userId: string,
  conversationId: string,
): Promise<boolean> {
  if (!(await ownGhostTrailOn(tx, userId))) return false;
  const exempt = await tx.get<{ n: number }>(
    `SELECT 1 AS n FROM conversation_privacy_exceptions
      WHERE user_id = ? AND ghost_trail_exempt = 1
        AND conversation_id = COALESCE(
          (SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?), ?)`,
    [userId, conversationId, conversationId],
  );
  return exempt === null;
}

/**
 * A private group's message as this device stores it: `metadata` with this
 * account's own id taken out of `mentioned_user_ids` while it is hidden in the
 * group.
 *
 * In a public group the server cuts a hidden member's mention before the
 * message is written. A private group's mentions travel inside the sealed body,
 * which no server reads, so the one party that can keep a hidden member out of
 * them is that member's own device, which is trusted for its own account. Taken
 * out, the mention rings nothing, counts in no badge and draws no pill here.
 * Other members' ids are theirs to judge, and stay. Metadata that is not a JSON
 * object, or that does not name this account, is stored as it came: the
 * applier refuses nothing by throwing.
 */
export async function withoutOwnMentionWhileHidden(
  tx: Pick<Tx, "get">,
  userId: string,
  conversationId: string,
  metadata: string | null,
): Promise<string | null> {
  if (metadata === null) return null;
  let fields: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return metadata;
    fields = parsed as Record<string, unknown>;
  } catch {
    return metadata;
  }
  const ids = fields.mentioned_user_ids;
  if (!Array.isArray(ids) || !ids.includes(userId)) return metadata;
  if (!(await selfHiddenIn(tx, userId, conversationId))) return metadata;
  return JSON.stringify({ ...fields, mentioned_user_ids: ids.filter(id => id !== userId) });
}
