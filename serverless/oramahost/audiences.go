package oramahost

// WHO A WRITE'S COPIES GO TO, SELECTED IN ITS COMMIT.
//
// An owed copy's audience selected by the commit itself (OweToSelected) is
// the audience as the commit leaves it: the select runs after the change. A
// member the change removes is no longer in it — they are told apart, on their
// own feed — and one it admits is. A change that empties the audience (a
// group deleted) names its topics from a read before the commit instead
// (GroupAudienceFor).

// AcceptedFeeds selects the feed of every current, accepted member of
// `conversationID`.
func AcceptedFeeds(conversationID string) Cond {
	return Cond{`SELECT 'user/' || user_id || '/feed' AS topic FROM conversation_participants
	             WHERE conversation_id = ? AND left_at IS NULL
	               AND COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'`, []interface{}{conversationID}}
}

// ParticipantFeeds selects the feed of every current participant of
// `conversationID` — invitees still pending among them, never a join request
// still pending (its requester was never admitted, and is told nothing).
func ParticipantFeeds(conversationID string) Cond {
	return Cond{`SELECT 'user/' || user_id || '/feed' AS topic FROM conversation_participants
	             WHERE conversation_id = ? AND left_at IS NULL
	               AND NOT (COALESCE(acceptance_status, 'ACCEPTED') = 'PENDING' AND requested_by IS NOT NULL)`,
		[]interface{}{conversationID}}
}

// GroupStateCopy is the copy telling a member's devices that the group's state
// chain moved to the link at `linkSeq`: they pull the chain on it.
func GroupStateCopy(conversationID string, linkSeq int64) Copy {
	return Copy{
		Kind: CopyEvent, EventType: "group-state.changed", Part: "group-state",
		Data: map[string]interface{}{"conversation_id": conversationID, "seq": linkSeq},
		IDs:  map[string]string{"conversation_id": conversationID},
	}
}

// OweGroupStateChange is GroupStateCopy to every accepted member's feed, as
// the commit leaves the group. Once a member — never twice, as the
// announcement that appended its event and then appended it again through
// PublishWakeMany did. A member the change took out is owed it apart
// (OweTo their feed), being out of the audience by then.
func (w ClientWrite) OweGroupStateChange(home, conversationID string, linkSeq int64) []DBOp {
	return w.OweToSelected(home, GroupStateCopy(conversationID, linkSeq), AcceptedFeeds(conversationID))
}
