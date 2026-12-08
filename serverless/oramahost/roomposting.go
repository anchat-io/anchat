package oramahost

// A READ-ONLY ROOM IS POSTED IN BY THE GROUP'S OWNER AND ADMINS, JUDGED IN THE
// COMMIT.
//
// A room of a public group may hold `group_rooms.posting_admins_only` = 1:
// then a message, or an edit of one, is an accepted, current OWNER's or
// ADMIN's of the GOVERNING group (governedAdminSQL), never a member's. The
// right is read from the group's roles at the moment of each write, never
// copied: a demoted admin stops posting at once, a promoted member starts. A
// conversation that is not a room (a group's General, a DM) has no room row,
// and is open to every member as before.
//
// Its refusal is a code of its own, ROOM_READ_ONLY. Never AUTH_FORBIDDEN: a
// send refused AUTH_FORBIDDEN tells the phone it is no longer part of the
// conversation, and one naming `not_a_participant` makes it leave the room. A
// member is still a member of a read-only room — they read it, react in it and
// delete their own messages there. The membership check stays first, so a
// caller who is no member is told that, by its own name.
//
// A read before the commit names the common refusal; the guard read as the
// commit starts is the authority, so a flag switched on, or an admin demoted,
// between the two is refused all the same.

// The refusal of a write into a read-only room by a caller who is no owner or
// admin of its group. Not retryable: the same request meets the same room.
const (
	CodeRoomReadOnly        = "ROOM_READ_ONLY"
	ReasonPostingAdminsOnly = "posting_admins_only"
)

// roomClosedSQL holds when the conversation `?` is a room only its group's
// owner and admins post in.
const roomClosedSQL = `EXISTS (SELECT 1 FROM group_rooms
	         WHERE conversation_id = ? AND posting_admins_only = 1)`

// MayPostStands holds when `userID` may post in `conversationID` as far as the
// room's posting rule goes: no read-only room is this conversation, or the
// caller is an accepted, current owner or admin of the group that governs it.
// Membership is MemberStands', judged beside it.
func MayPostStands(conversationID, userID string) Cond {
	return Cond{`NOT ` + roomClosedSQL + ` OR ` + governedAdminSQL,
		append([]interface{}{conversationID}, governedArgs(conversationID, userID)...)}
}

// PostingRefusal is the refusal of a write guarded by MayPostStands and a
// guard of its own: ROOM_READ_ONLY ReasonPostingAdminsOnly when the posting
// rule did not hold, `otherwise` when it did.
func PostingRefusal(conversationID, userID string, otherwise Answer) Answer {
	may := MayPostStands(conversationID, userID)
	other, otherArgs := refusalExpr(otherwise)
	return RefusedFrom(`CASE WHEN NOT (`+may.SQL+`) THEN `+RefusalSQL(CodeRoomReadOnly, ReasonPostingAdminsOnly)+`
	        ELSE `+other+` END`, append(append([]interface{}{}, may.Args...), otherArgs...)...)
}

// MayNotPostQuery is the read before the commit, for a pre-commit batch: one
// row (`c` = 1) when `userID` may not post in `conversationID` — a read-only
// room whose group they hold no owner's or admin's row of — and none when they
// may.
func MayNotPostQuery(conversationID, userID string) DBOp {
	may := MayPostStands(conversationID, userID)
	return Query(`SELECT 1 AS c WHERE NOT (`+may.SQL+`)`, may.Args...)
}

// AckRoomReadOnly answers the refusal the commit's PostingRefusal gives, before
// the commit: the same code, message and reason in the details.
func AckRoomReadOnly() {
	AckReason(CodeRoomReadOnly, ReasonPostingAdminsOnly, false, nil)
}
