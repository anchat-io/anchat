package oramahost

// WHO A WRITE OF A CONVERSATION'S EVENTS IS TOLD TO (since
// migration 0212 the join floor is gone).
//
// A member who joined a PRIVATE conversation later saw only what was said from
// their join on, so a writer that fanned an event out to each member's feed
// asked who was entitled to which message (`created_seq` against `join_seq`).
// The server holds no private conversation any more: every conversation it
// holds is a public group, an archive, whose whole history every member is
// promised, so the question has one answer — every accepted, current member —
// and the floor's rule, its `join_seq` and `crypto_model` reads and the
// per-event filter (`KeepForMember`) went with the groups they served. What a
// private group's floor became is the sender's own rule: a message is
// deposited only to the members of the head the sender holds.

// acceptedMembersSQL is every accepted, current participant, one row each. The
// rows are read BEFORE a write and not in it (see AcceptedMembers).
const acceptedMembersSQL = `SELECT user_id FROM conversation_participants
 WHERE conversation_id = ?
   AND left_at IS NULL
   AND (acceptance_status = 'ACCEPTED' OR acceptance_status IS NULL)
 ORDER BY user_id`

// AcceptedMembers lists the accepted, current participants of a conversation.
// `ok` is false when the read failed — the caller must not fall back to
// "nobody" or to a guess, and refuses retryably: it reads only membership,
// which a delete or an edit does not move, so a writer asks BEFORE it writes;
// asked after the commit, a failure could only be logged while members missed
// the change.
func AcceptedMembers(conversationID string) ([]string, bool) {
	if conversationID == "" {
		return []string{}, true
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if err := DBQueryBatchIntoConsistency(
		[]DBOp{Query(acceptedMembersSQL, conversationID)},
		[]interface{}{&rows},
		"",
	); err != nil {
		return nil, false
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.UserID)
	}
	return out, true
}
