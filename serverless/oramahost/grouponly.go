package oramahost

// A GROUP'S ROLES ARE THE GROUP'S ALONE.
//
// An OWNER or ADMIN is a role of a GROUP. A room's participant rows say only
// that the member is in the room; a right in a room is the right in its group
// (IsAdmin). A function that changes a member's role reads the caller's role
// off the conversation it is given, so it asks first that this is a group:
// otherwise a legacy room row still saying OWNER (written before room rows
// were always MEMBER) would let its holder promote and demote on the room's id
// and announce a role change to the room. Legacy room rows are not corrected;
// with this and IsAdmin, nothing reads them as authority.

// RefuseNotAGroup answers the request and returns false when `conversationID`
// is not a GROUP: NOT_FOUND when there is no such conversation, VALIDATION_FAILED
// (final, reason roles_are_a_groups) when it is a direct chat or a room, and a
// retryable STORAGE_ERROR when it could not be read — could-not-tell is never
// taken for either. true: a group, the role reads may go on.
func RefuseNotAGroup(conversationID string) bool {
	var rows []struct {
		Type string `json:"conversation_type"`
	}
	if !DBQueryInto(
		`SELECT conversation_type FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{conversationID}, &rows,
	) {
		AckError("STORAGE_ERROR", "could not read the conversation", true)
		return false
	}
	if len(rows) == 0 {
		AckError("NOT_FOUND", "conversation not found", false)
		return false
	}
	if rows[0].Type != "GROUP" {
		AckReason("VALIDATION_FAILED", "roles_are_a_groups", false, nil)
		return false
	}
	return true
}
