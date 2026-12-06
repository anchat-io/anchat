package oramahost

// A GROUP'S OWNER LEAVES BY HANDING IT OVER OR DELETING IT.
//
// Every route by which a member leaves a group on their own — a self-leave
// (participant-remove), blocking the group (block-group) — must refuse its
// owner. Leaving as a member leaves a group whose created_by names someone no
// longer in it: nobody can delete it, transfer it, or use any owner power
// again. An honest client does not send one — the owner's leave is
// conversation.transfer-owner or conversation.delete, and the membership
// reconcile does not re-send a leave still on its way — so a refusal here is a
// client whose view of ownership was wrong or a
// modified one, and the server is the authority on who owns a group.

// OwnerMustTransferOrDelete is the reason the refusal names; the client tells
// the user to hand the group over or delete it.
const OwnerMustTransferOrDelete = "owner_must_transfer_or_delete"

// RefuseOwnerLeave answers the request when `userID` is the owner of the GROUP
// `conversationID` (VALIDATION_FAILED, final), or when that could not be read
// (STORAGE_ERROR, retryable). proceed=true: not a group's owner, so the leave
// goes on — a room (left with its group), a direct chat, or no conversation row
// at all (no owner to keep).
func RefuseOwnerLeave(conversationID, userID string) bool {
	var conv []struct {
		ConversationType string `json:"conversation_type"`
		CreatedBy        string `json:"created_by"`
	}
	if !DBQueryInto(
		`SELECT conversation_type, created_by FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{conversationID}, &conv,
	) {
		AckError("STORAGE_ERROR", "could not read the conversation", true)
		return false
	}
	if len(conv) == 1 && conv[0].ConversationType == "GROUP" && conv[0].CreatedBy == userID {
		AckErrorWithDetails("VALIDATION_FAILED", "the owner hands the group over or deletes it", false,
			map[string]interface{}{"reason": OwnerMustTransferOrDelete})
		return false
	}
	return true
}

// OwnerNotRemovable is the reason the refusal of an admin's removal of the
// group's owner names: the client tells the user the owner leaves
// only by handing the group over.
const OwnerNotRemovable = "owner_not_removable"

// GroupOwnedBySQL — the one statement of "this user is the owner of the group
// this conversation is, or belongs to", from `FROM`: the early read
// that names the refusal (RefuseOwnerRemoval) and the commit's guard
// (OwnerRemovalGuard) are built on it, so they cannot disagree. Args:
// GroupOwnedByArgs.
//
// "The owner" is `conversations.created_by` of a GROUP, the one authority
// RoleOnReturnSQL reads too — never the role string on a participant row, which
// goes stale (an owner an admin evicted keeps OWNER on the row they left). A
// room takes its governance from its parent group (IsAdmin resolves the same
// way), so the owner of the group is not removable from one of its rooms either.
const GroupOwnedBySQL = `FROM conversations
		 WHERE conversation_type = 'GROUP' AND created_by = ?
		   AND conversation_id IN (
		     ?,
		     (SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?)
		   )`

// GroupOwnedByArgs — the arguments of GroupOwnedBySQL.
func GroupOwnedByArgs(conversationID, userID string) []interface{} {
	return []interface{}{userID, conversationID, conversationID}
}

// OwnerRemovalGuard — the commit's half of the rule: the target is
// NOT the owner of the group, as the commit starts. The early read can be
// overtaken: a conversation.transfer-owner that makes the target the owner
// between that read and the commit would otherwise let the removal commit. A
// guard miss it causes is answered OwnerRemovalRefusal — never as a removal
// that happened, and never silently.
func OwnerRemovalGuard(conversationID, userID string) Cond {
	return Cond{SQL: `NOT EXISTS (SELECT 1 ` + GroupOwnedBySQL + `)`, Args: GroupOwnedByArgs(conversationID, userID)}
}

// OwnerRemovalRefusal — the answer a write whose guard held OwnerRemovalGuard
// gives when the guard misses: the owner refusal if the target is the owner,
// else `otherwise` (the write's other fact: the member is gone already, which
// is done). The owner is named first. Stored in the write's record like any
// answer, and given again to every later run of the request.
func OwnerRemovalRefusal(conversationID, userID string, otherwise Answer) Answer {
	other, otherArgs := refusalExpr(otherwise)
	return RefusedFrom(`CASE WHEN EXISTS (SELECT 1 `+GroupOwnedBySQL+`)
	        THEN `+RefusalSQL("AUTH_FORBIDDEN", OwnerNotRemovable)+`
	        ELSE `+other+` END`,
		append(GroupOwnedByArgs(conversationID, userID), otherArgs...)...)
}

// RefuseOwnerRemoval answers the request when `targetUserID` is the owner of
// the GROUP `conversationID` is, or of the group a ROOM `conversationID` belongs
// to (AUTH_FORBIDDEN, final), or when that could not be read (STORAGE_ERROR,
// retryable). proceed=true: not the owner of a group, so the removal goes on —
// to a commit that asks again (OwnerRemovalGuard).
//
// An owner leaves by handing the group over or deleting it
// (RefuseOwnerLeave), never by being removed by someone else. The caller does
// not ask this of a member's own leave: that is RefuseOwnerLeave's.
func RefuseOwnerRemoval(conversationID, targetUserID string) bool {
	var owned []struct {
		Owned int `json:"owned"`
	}
	if !DBQueryInto(`SELECT 1 AS owned `+GroupOwnedBySQL+` LIMIT 1`,
		GroupOwnedByArgs(conversationID, targetUserID), &owned) {
		AckError("STORAGE_ERROR", "could not read the conversation", true)
		return false
	}
	if len(owned) == 1 {
		AckErrorWithDetails("AUTH_FORBIDDEN", "the owner leaves only by a hand-over", false,
			map[string]interface{}{"reason": OwnerNotRemovable})
		return false
	}
	return true
}
