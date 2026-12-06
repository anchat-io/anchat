package oramahost

// Privacy exceptions end with the membership they belong to.
//
// An exception lifts a protection (Ghost Trail, Voice Mask, Wallet Cloak) for
// ONE membership: the row in conversation_privacy_exceptions, plus the Ghost
// Trail flag projected onto the member's conversation_participants row so other
// members' devices can see it. When the membership ends — the member leaves or
// is removed, the conversation is deleted, the account vanishes — the exception
// has to end in the same commit.
//
// Left behind, it was worse than clutter. The app could neither list nor remove
// it, and rejoining the same group re-activates the SAME participant row
// (participant-add and join-request-create both upsert on
// (conversation_id, user_id)), so the old exception silently applied again to
// someone who never chose it for their new membership.
//
// Every function that ends a membership appends these ops to the write that
// sets left_at. They are idempotent, so a retried request repeats them safely.

// EndMemberExceptionsOps ends one member's exceptions in one conversation,
// only where `where` holds — a write's Applied(), or what a departure riding
// another change decided (block-group's leave); Always() for a commit that is
// the departure whole.
func EndMemberExceptionsOps(conversationID, userID string, where Cond) []DBOp {
	return []DBOp{
		Exec(
			`DELETE FROM conversation_privacy_exceptions WHERE conversation_id = ? AND user_id = ? AND `+where.SQL,
			append([]interface{}{conversationID, userID}, where.Args...)...,
		),
		Exec(
			`UPDATE conversation_participants SET ghost_trail_exempt = 0
			 WHERE conversation_id = ? AND user_id = ? AND ghost_trail_exempt != 0 AND `+where.SQL,
			append([]interface{}{conversationID, userID}, where.Args...)...,
		),
	}
}

// EndConversationExceptionsOps ends every member's exceptions in a conversation
// that is being deleted, only where `where` holds.
func EndConversationExceptionsOps(conversationID string, where Cond) []DBOp {
	return []DBOp{
		Exec(
			`DELETE FROM conversation_privacy_exceptions WHERE conversation_id = ? AND `+where.SQL,
			append([]interface{}{conversationID}, where.Args...)...,
		),
		Exec(
			`UPDATE conversation_participants SET ghost_trail_exempt = 0
			 WHERE conversation_id = ? AND ghost_trail_exempt != 0 AND `+where.SQL,
			append([]interface{}{conversationID}, where.Args...)...,
		),
	}
}

// Always is the condition that always holds: for statements of a commit that
// applies whole, with no guard of its own.
func Always() Cond { return Cond{"1", nil} }

// EndUserExceptionsOps ends all of one user's exceptions, in every conversation.
func EndUserExceptionsOps(userID string) []DBOp {
	return []DBOp{
		Exec(`DELETE FROM conversation_privacy_exceptions WHERE user_id = ?`, userID),
		Exec(
			`UPDATE conversation_participants SET ghost_trail_exempt = 0
			 WHERE user_id = ? AND ghost_trail_exempt != 0`,
			userID,
		),
	}
}
