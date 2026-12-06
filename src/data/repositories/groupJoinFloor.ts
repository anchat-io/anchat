/**
 * The join floor of a PRIVATE group's member, as its log says it.
 *
 * A message's position in a private group is the log head it was sealed at, `(rev,
 * entry_hash)`, carried inside its seal (`MessageBody.logAt`). A member's floor is the rev of
 * the entry that INVITED it: a message sealed below it was said before the member was asked
 * in, and is dropped on arrival (`GROUP_BELOW_FLOOR`) and owed to nobody who joined above it
 * (the bounded re-address, `readdressOwed.ts`). The floor is a log position, never a clock.
 *
 * Absent and zero are two facts: the creator (listed at genesis, never invited) has NO floor;
 * a floor that cannot be read (no invite recorded for the member on this device) is UNKNOWN,
 * and a caller never reads it as "no floor". A room has no log of its own; its floor is its
 * group's.
 */
import type { Tx } from "@/infrastructure/db";

export type LogJoinFloor =
  | { kind: "none" }
  | { kind: "at"; rev: number }
  /** Invited at or before `rev` (this device anchored there and applied no invite of it). */
  | { kind: "atMost"; rev: number }
  | { kind: "unknown" };

async function logOwnerOf(tx: Tx, conversationId: string): Promise<string> {
  const room = await tx.get<{ parent_group_id: string }>(
    `SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?`,
    [conversationId],
  );
  return room?.parent_group_id ?? conversationId;
}

/** The floor of `userId` in a private group or one of its rooms, as the log says. */
export async function privateJoinFloor(
  tx: Tx,
  conversationId: string,
  userId: string,
): Promise<LogJoinFloor> {
  const owner = await logOwnerOf(tx, conversationId);
  const peer = await tx.get<{ invite_rev: number | null; invite_rev_at_most: number | null }>(
    `SELECT invite_rev, invite_rev_at_most FROM group_log_peers
      WHERE conversation_id = ? AND account_id = ?`,
    [owner, userId],
  );
  if (peer?.invite_rev !== null && peer?.invite_rev !== undefined) {
    return { kind: "at", rev: peer.invite_rev };
  }
  // The creator is listed by the genesis and was never invited: no floor.
  const genesisAuthor = await tx.get<{ author_user_id: string | null }>(
    `SELECT author_user_id FROM group_log_entries WHERE conversation_id = ? AND rev = 0`,
    [owner],
  );
  if (genesisAuthor?.author_user_id === userId) return { kind: "none" };
  if (peer?.invite_rev_at_most !== null && peer?.invite_rev_at_most !== undefined) {
    return { kind: "atMost", rev: peer.invite_rev_at_most };
  }
  return { kind: "unknown" };
}

/**
 * Whether a message sealed at log rev `rev` lies BELOW `userId`'s floor in a private
 * conversation: provably so. A floor that is unknown or absent proves nothing, and the message
 * is not refused for it (the mailbox keeps no second copy of what is dropped).
 */
export async function belowPrivateJoinFloor(
  tx: Tx,
  conversationId: string,
  userId: string,
  rev: number,
): Promise<boolean> {
  const floor = await privateJoinFloor(tx, conversationId, userId);
  return floor.kind === "at" && rev < floor.rev;
}
