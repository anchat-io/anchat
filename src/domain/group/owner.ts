/**
 * Who owns a group.
 *
 * The owner of a GROUP is whoever `conversations.created_by` names — the server's
 * rule (oramahost/rolekept.go RoleOnReturnSQL, ownerleave.go RefuseOwnerRemoval)
 * and the client's, one source. The role string on a participant row is NOT the
 * owner: it goes stale (an owner an admin evicted keeps OWNER on the row they
 * left; a successor's row can lag the hand-over). A direct chat's or a room's
 * creator is created_by of that conversation too and holds no owner role there.
 */
interface OwnedConversation {
  conversation_type: string;
  created_by: string | null;
}

/** The owner's user id of a GROUP; null for anything else (or no conversation). */
export function groupOwnerId(conversation: OwnedConversation | null | undefined): string | null {
  return conversation?.conversation_type === "GROUP" ? conversation.created_by : null;
}

export function isGroupOwner(
  conversation: OwnedConversation | null | undefined,
  userId: string | null | undefined,
): boolean {
  const owner = groupOwnerId(conversation);
  return !!owner && owner === userId;
}

/**
 * Who may promote a member to ADMIN or demote one: the
 * group's OWNER alone, the rule of serverless/participant-promote and
 * participant-demote. The use case (changeMemberRole) and the group screen ask
 * THIS, so an admin is neither shown the actions nor allowed to queue them. An
 * admin's removal of a member is a different right (removeMember) and stays.
 */
export function canChangeMemberRoles(
  conversation: OwnedConversation | null | undefined,
  userId: string | null | undefined,
): boolean {
  return isGroupOwner(conversation, userId);
}

/**
 * The reason the server names when an admin's removal of the group's owner is
 * refused (AUTH_FORBIDDEN, oramahost/ownerleave.go OwnerNotRemovable). An honest
 * client never sends one (removeMember refuses first), so seeing it means this
 * device's view of who owns the group was wrong, or the client was modified.
 */
export const OWNER_NOT_REMOVABLE = "owner_not_removable";

/**
 * Who may remove `target` from the group: an owner or
 * admin, never the group's owner as the target, and an ADMIN only by the
 * group's owner — the rule of serverless/participant-remove's commit guard
 * (oramahost/adminguard.go AdminRemovalAuthority), as canBanMember is
 * group-ban's. `group` is the GOVERNING group (a room's parent) and the roles
 * are its accepted roles. The use case (removeMember) and the group screen ask
 * THIS, so an admin is neither shown removing another admin nor allowed to
 * queue it.
 */
export function canRemoveMember(
  group: OwnedConversation | null | undefined,
  actor: { userId: string; role: string | null },
  target: { userId: string; role: string | null },
): boolean {
  if (actor.role !== "OWNER" && actor.role !== "ADMIN") return false;
  if (isGroupOwner(group, target.userId)) return false;
  if (target.role === "ADMIN") return isGroupOwner(group, actor.userId);
  return true;
}

/**
 * The reasons the server names when a removal by someone else is refused for
 * the caller's right (AUTH_FORBIDDEN, oramahost/adminguard.go): the caller is no
 * admin of the group any more, or removed an admin without being the owner.
 * An honest client sends neither (removeMember refuses first) unless its view
 * of the roles lagged the server's.
 */
export const NOT_AN_ADMIN = "not_an_admin";
export const ONLY_OWNER_REMOVES_ADMIN = "only_owner_removes_admin";
