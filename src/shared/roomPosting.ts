/**
 * Who may post in a room: the one rule every place on this device asks — the
 * composer, the Reply and Edit entries, the send and edit use cases.
 *
 * A room of a public group may be read only (`posting_admins_only` = 1): then
 * only the owner and the admins of its GROUP post, edit or reply there; members
 * still read, react and delete their own messages. The role is the group's,
 * never the room's own participant row (room rows are always MEMBER, so the
 * room's would close the owner out of their own announcements). The server
 * holds the same rule (serverless/oramahost/roomposting.go) and is the
 * authority; this keeps a phone from offering what will be refused.
 *
 * No room — a group's General, a DM, any conversation that is not a room —
 * posts as before. A role not known yet is no right: a read-only room shows a
 * member no composer for an instant rather than an owner's for one.
 */
export function mayPostInRoom(
  room: { posting_admins_only: number } | null | undefined,
  groupRole: string | null | undefined,
): boolean {
  if (!room || room.posting_admins_only !== 1) return true;
  return groupRole === "OWNER" || groupRole === "ADMIN";
}
