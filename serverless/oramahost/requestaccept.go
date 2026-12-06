package oramahost

// ACCEPTING A GROUP INVITATION: the part of the commit
// `message-request-accept` builds for the person answering an invitation: the
// accept itself, the conversation out of PENDING_ACCEPTANCE, the accepted
// member's row as the event on the conversation topic, the copies owed to every
// member's feed and request inbox, and the conversation as it stands to the
// acceptor. A group's rooms (MirrorIntoRooms) are the caller's to add. A DM's
// accept never reaches the server: it is a deposit.

// AcceptRequest builds that shared part for `userID`'s pending row in
// `conversationID`, accepted at `acceptedAt`. The Write carries Home, Change, Event
// and Owe; the caller sets the Guard and adds whatever else its conversation needs.
func AcceptRequest(w ClientWrite, conversationID, userID, acceptedAt string) Write {
	home := "conversation/" + conversationID
	applied := w.Applied()
	change := []DBOp{
		Exec(
			// join_seq is the conversation's LAST seq before this accept, so the
			// member's view begins here: their own join event and everything
			// after it, and nothing said before they were in (protocol).
			// `- 1` and not the accept's own seq: a member who could not see the
			// event that admitted them would begin mid-sentence.
			//
			// The row records the accept's own seq.
			`UPDATE conversation_participants
			 SET acceptance_status = 'ACCEPTED', joined_at = ?,
			     join_seq = MAX(COALESCE(`+SeqRefSQL()+`, 1) - 1, 0),
			     server_seq = `+RowSeqSQL()+`
			 WHERE conversation_id = ? AND user_id = ? AND `+applied.SQL,
			append([]interface{}{acceptedAt, home, home, conversationID, userID},
				applied.Args...)...,
		),
		// Out of PENDING_ACCEPTANCE, so it shows in the other peer's chat list
		// (useSummaries / useFriends filter on ACTIVE).
		Exec(
			`UPDATE conversations
			 SET status = 'ACTIVE', updated_at = ?
			 WHERE conversation_id = ? AND status = 'PENDING_ACCEPTANCE' AND `+applied.SQL,
			append([]interface{}{acceptedAt, conversationID}, applied.Args...)...,
		),
	}

	ids := map[string]string{
		"conversation_id": conversationID,
		"user_id":         userID,
	}
	// The acceptor's row as the commit wrote it — its invited_by provenance
	// with it. NO PROFILE BUNDLE: the two sides
	// get each other's profile as a key granted over their pairwise session and
	// pull the encrypted blob, not as plaintext in an event the log keeps.
	accepted := ParticipantJSON("p")
	const theRow = `FROM conversation_participants p WHERE p.conversation_id = ? AND p.user_id = ?`
	// Every accepted member as the commit leaves them — the acceptor among
	// them, so their own other devices learn of it.
	const members = `FROM conversation_participants p
	        JOIN conversation_participants am
	          ON am.conversation_id = p.conversation_id AND am.left_at IS NULL
	         AND COALESCE(am.acceptance_status, 'ACCEPTED') = 'ACCEPTED'
	        WHERE p.conversation_id = ? AND p.user_id = ?`
	row := []interface{}{conversationID, userID}

	// The canonical conversation seq rides every copy as server_seq (#6/#14):
	// the participant row is multi-topic.
	copied := Copy{Kind: CopyEvent, EventType: "message-request.accepted", IDs: ids, Stamp: StampServerSeq}
	owe := w.OweRows(home, copied, RowData{
		Topic: `'user/' || am.user_id || '/feed'`, JSON: accepted, From: members, Args: row,
	})
	owe = append(owe, w.OweRows(home, copied, RowData{
		Topic: `'user/' || am.user_id || '/requests'`, JSON: accepted, From: members, Args: row,
	})...)
	// The conversation as it stands, to the acceptor: their floor starts at this
	// accept, so whatever the owner changed since the invite — screenshot
	// protection, the hidden member list, the background — reaches them only
	// this way.
	owe = append(owe, w.OweRows(home, Copy{Kind: CopyEvent, EventType: "conversation.updated",
		IDs: map[string]string{"conversation_id": conversationID}, Stamp: StampServerSeq,
		Part: "snapshot"}, RowData{
		Topic: `'user/' || p.user_id || '/feed'`, JSON: ConversationSnapshotJSON("c"),
		From: `FROM conversation_participants p JOIN conversations c ON c.conversation_id = p.conversation_id
		       WHERE p.conversation_id = ? AND p.user_id = ?`,
		Args: row,
	})...)
	// No `message_requests:accepted` trigger: nothing subscribes to it
	// (serverless/triggers.json) and no handler or client reads it.
	return Write{
		Home:   home,
		Change: change,
		Event:  w.EventFrom(home, "message-request.accepted", accepted, theRow, row, ids, StampServerSeq),
		Owe:    owe,
	}
}
