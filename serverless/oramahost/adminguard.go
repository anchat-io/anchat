package oramahost

// A MODERATION WRITE IS AN ADMIN'S, JUDGED IN ITS COMMIT.
//
// The caller's role used to be read before the commit (IsAdmin) and never
// again: an admin demoted, removed or handed the group away between that read
// and the commit still removed, renamed, rejected or created a room. The read
// stays, to name the refusal; the guard is the authority, read once as the
// commit starts, from the same rows IsAdminSQL reads — the GOVERNING
// conversation's (a room's is its group), an ACCEPTED, current row.
//
// Removing an admin is the owner's (B-3), as demoting one (participant-demote)
// and banning one (BanAuthority) are: an admin who could remove another admin
// could strip them of the role a re-invite never gives back.

// The refusals a moderation guard names, each a fact of its own.
const (
	// ReasonNotAnAdmin: the caller is not an accepted, current owner or admin
	// of the governing group.
	ReasonNotAnAdmin = "not_an_admin"
	// ReasonNotTheOwner: the write is the owner's alone.
	ReasonNotTheOwner = "not_the_owner"
	// ReasonOnlyOwnerRemovesAdmin: an admin is removed by the owner alone.
	ReasonOnlyOwnerRemovesAdmin = "only_owner_removes_admin"
)

// The role reads, on the conversation that governs `?` — its parent group for a
// room, itself otherwise. Args: the user, the conversation, the conversation.
const (
	governedAdminSQL = `EXISTS (SELECT 1 FROM conversation_participants gr
	       WHERE gr.user_id = ? AND gr.left_at IS NULL AND gr.role IN ('OWNER', 'ADMIN')
	         AND COALESCE(gr.acceptance_status, 'ACCEPTED') = 'ACCEPTED'
	         AND gr.conversation_id = COALESCE(
	           (SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?), ?))`
	governedOwnerSQL = `EXISTS (SELECT 1 FROM conversation_participants gr
	       WHERE gr.user_id = ? AND gr.left_at IS NULL AND gr.role = 'OWNER'
	         AND COALESCE(gr.acceptance_status, 'ACCEPTED') = 'ACCEPTED'
	         AND gr.conversation_id = COALESCE(
	           (SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?), ?))`
	governedPlainAdminSQL = `EXISTS (SELECT 1 FROM conversation_participants gr
	       WHERE gr.user_id = ? AND gr.left_at IS NULL AND gr.role = 'ADMIN'
	         AND COALESCE(gr.acceptance_status, 'ACCEPTED') = 'ACCEPTED'
	         AND gr.conversation_id = COALESCE(
	           (SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?), ?))`
)

func governedArgs(conversationID, userID string) []interface{} {
	return []interface{}{userID, conversationID, conversationID}
}

// AdminStands holds when `userID` is an accepted, current OWNER or ADMIN of the
// conversation that governs `conversationID`, read as the commit starts.
func AdminStands(conversationID, userID string) Cond {
	return Cond{governedAdminSQL, governedArgs(conversationID, userID)}
}

// OwnerStands holds when `userID` is the accepted, current OWNER of the
// conversation that governs `conversationID`.
func OwnerStands(conversationID, userID string) Cond {
	return Cond{governedOwnerSQL, governedArgs(conversationID, userID)}
}

// AdminRemovalAuthority holds when `caller` may remove `target`: the caller is
// an accepted, current owner or admin, and the target is no accepted admin
// unless the caller is the owner. The owner as a target is OwnerRemovalGuard's.
func AdminRemovalAuthority(conversationID, caller, target string) Cond {
	args := governedArgs(conversationID, caller)
	args = append(args, governedArgs(conversationID, target)...)
	args = append(args, governedArgs(conversationID, caller)...)
	return Cond{governedAdminSQL + ` AND (NOT ` + governedPlainAdminSQL + ` OR ` + governedOwnerSQL + `)`, args}
}

// AdminRefusal is the refusal of a write guarded by AdminStands and a guard of
// its own: AUTH_FORBIDDEN ReasonNotAnAdmin when the caller's role is gone,
// `otherwise` when it stood and the write's own guard did not.
func AdminRefusal(conversationID, caller string, otherwise Answer) Answer {
	other, otherArgs := refusalExpr(otherwise)
	return RefusedFrom(`CASE WHEN NOT `+governedAdminSQL+`
	        THEN `+RefusalSQL("AUTH_FORBIDDEN", ReasonNotAnAdmin)+`
	        ELSE `+other+` END`,
		append(governedArgs(conversationID, caller), otherArgs...)...)
}

// OwnerRefusal is AdminRefusal for a write guarded by OwnerStands
// (ReasonNotTheOwner).
func OwnerRefusal(conversationID, caller string, otherwise Answer) Answer {
	other, otherArgs := refusalExpr(otherwise)
	return RefusedFrom(`CASE WHEN NOT `+governedOwnerSQL+`
	        THEN `+RefusalSQL("AUTH_FORBIDDEN", ReasonNotTheOwner)+`
	        ELSE `+other+` END`,
		append(governedArgs(conversationID, caller), otherArgs...)...)
}

// AdminRemovalRefusal is the refusal of a removal guarded by
// AdminRemovalAuthority: the caller's role gone (ReasonNotAnAdmin), an admin
// target and a caller who is not the owner (ReasonOnlyOwnerRemovesAdmin), else
// `otherwise`.
func AdminRemovalRefusal(conversationID, caller, target string, otherwise Answer) Answer {
	other, otherArgs := refusalExpr(otherwise)
	args := governedArgs(conversationID, caller)
	args = append(args, governedArgs(conversationID, target)...)
	args = append(args, governedArgs(conversationID, caller)...)
	args = append(args, otherArgs...)
	return RefusedFrom(`CASE WHEN NOT `+governedAdminSQL+`
	        THEN `+RefusalSQL("AUTH_FORBIDDEN", ReasonNotAnAdmin)+`
	        WHEN `+governedPlainAdminSQL+` AND NOT `+governedOwnerSQL+`
	        THEN `+RefusalSQL("AUTH_FORBIDDEN", ReasonOnlyOwnerRemovesAdmin)+`
	        ELSE `+other+` END`, args...)
}

// GoverningRoleOf reads the role `userID` holds in the conversation that
// governs `conversationID` — "OWNER" or "ADMIN" from an accepted, current row
// (IsAdminSQL), "" for anyone else. ok=false: the read failed.
func GoverningRoleOf(conversationID, userID string) (role string, ok bool) {
	var rows []struct {
		Role string `json:"role"`
	}
	if !DBQueryInto(IsAdminSQL, []interface{}{userID, conversationID, conversationID}, &rows) {
		return "", false
	}
	if len(rows) == 0 {
		return "", true
	}
	return rows[0].Role, true
}

// AdminRefusalAs is AdminRefusal whose refusal for the caller's role is
// `notAdmin` — a write that sends something back with its refusal
// (conversation-update's group restore) builds its own.
func AdminRefusalAs(conversationID, caller string, notAdmin, otherwise Answer) Answer {
	refusal, refusalArgs := refusalExpr(notAdmin)
	other, otherArgs := refusalExpr(otherwise)
	args := append(governedArgs(conversationID, caller), refusalArgs...)
	return RefusedFrom(`CASE WHEN NOT `+governedAdminSQL+` THEN `+refusal+` ELSE `+other+` END`,
		append(args, otherArgs...)...)
}
