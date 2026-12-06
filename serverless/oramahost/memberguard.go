package oramahost

// A WRITE INTO A CONVERSATION IS AN ACCEPTED MEMBER'S, JUDGED IN ITS COMMIT.
//
// A join request and an invitation are rows of `conversation_participants`
// with `left_at` NULL and `acceptance_status` PENDING: a read that asks only
// `left_at IS NULL` takes a stranger who asked to join a public group for a
// member, and message.create stored and pushed that stranger's message to every
// member. Every write that speaks INTO a conversation is its accepted, current
// members' (AcceptedMemberSQL), and it is judged in the commit that writes it:
// a read before the commit is a name for the refusal, never the authority — a
// member removed between the two is refused by the guard.
//
// No block is judged here: a person's block is the blocker's own account
// record (a DM has no server row), and a group block is its own
// concept (group_blocks, judged where an admission is written).

// ReasonNotAParticipant names a write refused because its author is not an
// accepted, current participant of the conversation it writes into.
const ReasonNotAParticipant = "not_a_participant"

// MemberStands holds when `userID` is an accepted, current participant of the
// conversation, read as the commit starts.
func MemberStands(conversationID, userID string) Cond {
	return Cond{`EXISTS (SELECT 1 FROM conversation_participants
	                WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
	                  AND ` + AcceptedMemberSQL + `)`, []interface{}{conversationID, userID}}
}

// AndCond is `a` and `b`, both holding.
func AndCond(a, b Cond) Cond {
	return Cond{`(` + a.SQL + `) AND (` + b.SQL + `)`, append(append([]interface{}{}, a.Args...), b.Args...)}
}

// MemberWriteRefusal is the refusal of a write guarded by MemberStands and a
// guard of its own: not a participant (AUTH_FORBIDDEN ReasonNotAParticipant)
// by its own name, and `otherwise` when the membership held and its own guard
// did not.
func MemberWriteRefusal(conversationID, userID string, otherwise Answer) Answer {
	m := MemberStands(conversationID, userID)
	other, otherArgs := refusalExpr(otherwise)
	return RefusedFrom(`CASE WHEN NOT `+m.SQL+` THEN `+RefusalSQL("AUTH_FORBIDDEN", ReasonNotAParticipant)+`
	        ELSE `+other+` END`, append(append([]interface{}{}, m.Args...), otherArgs...)...)
}
