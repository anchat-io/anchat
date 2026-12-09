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

/**
 * What sits in the composer's slot. A member who may not post in a read-only
 * room gets the read-only bar — no field, no attachment or send button, no
 * Reply — and only when nothing else closes the composer: a stopped device, a
 * group being left, a suspension or a block keep the disabled composer that
 * names them, as before. A role not known yet decides nothing: the disabled
 * composer stays until it is known, so an owner or admin opening a read-only
 * room never sees the members' bar flash.
 */
export function composerSlot(input: {
  mayPostHere: boolean;
  roleKnown: boolean;
  otherwiseClosed: boolean;
}): "composer" | "readOnlyBar" {
  return !input.mayPostHere && input.roleKnown && !input.otherwiseClosed
    ? "readOnlyBar"
    : "composer";
}

/**
 * Who may post in a room being created, as the create sends it: read only only
 * where the switch is offered (a public group's room, to its owner and admins).
 */
export function postingAdminsOnlyOnCreate(canSetReadOnly: boolean, readOnly: boolean): 0 | 1 {
  return canSetReadOnly && readOnly ? 1 : 0;
}
