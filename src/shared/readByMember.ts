/**
 * Whether any OTHER member of a conversation has read the message at
 * `position` (its `created_seq`), from their read cursors.
 *
 * A member counts only for a message above their floor (`join_seq`, their
 * admission): a message placed before they were in, they never saw, wherever
 * their cursor stands. That is the server's rule for what a member may read
 * (`oramahost/joinfloor.go`). `floor` is null where nothing is below a floor: a
 * public (archive) group and a member whose `join_seq` is 0, such as a DM.
 *
 * Two messages sent before the invitee accepted showed as
 * seen the moment the invitee opened the group.
 */
export interface OtherMemberCursor {
  seq: number;
  floor: number | null;
}

export function readByAnyMember(
  position: number | null | undefined,
  cursors: OtherMemberCursor[],
): boolean {
  // A message the server has not placed yet cannot have been read.
  if (position == null) return false;
  return cursors.some(c => c.seq >= position && (c.floor == null || position > c.floor));
}
