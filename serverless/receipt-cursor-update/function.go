// receipt-cursor-update — handler for the `receipt.cursor.update` op.
//
// Advances the caller's read cursor in a conversation (a public group or one
// of its rooms) to `last_read_message_id`, monotonically: only if the new
// cursor's message stands strictly further on in the conversation
// (`created_seq`, migration 0067) than the current cursor (`last_read_seq`,
// 0068). Position, not `sent_at`: the sender chooses `sent_at`, and a date
// in the future would have frozen every reader's cursor.
//
// TWO CURSORS, DECIDED WHEN WRITTEN (migration 0346). The own cursor
// (`last_read_message_id`, `last_read_seq`) always advances: the reader's own
// devices read it back (sync-backfill hands each account its own row), their
// unread counts follow it, and so does the badge sync. It must: an earlier
// privacy fix skipped the own write under Ghost Trail and the iPhone badge
// climbed by one per message for good. The published cursor
// (`published_read_message_id`, `published_read_seq`) advances in the same
// statement only where the reader is not hidden in the conversation
// (oh.HiddenInSQL: Ghost Trail on, and no exception for its group). Peers are
// served the published cursor and nothing else. A later change of the flag
// publishes nothing: the next read publishes the position it reaches.
//
// ONE COMMIT, HOMED ON THE READER'S OWN FEED, whoever reads. Its event there
// tells the reader's other devices (they sit on the list, not subscribed to the
// conversation); the copy to the conversation topic — live "Seen by" and double
// ticks — is owed only where the same commit finds the reader not hidden. A
// commit homed on the conversation topic would take a seq there for a hidden
// read too, and the gap would tell every member a read happened.
//
// The cursor is monotonic and idempotent — re-advancing to the same value is a
// no-op write — so rapid client calls do not compound on the server. An
// advance that moves nothing announces nothing and takes no seq.
//
// Reference: feature #82 (Read-state cursor)
package main

import (
	oh "anchat/serverless/oramahost"
)

// request: `timestamp`, the reading device's own stamp, is still sent by every
// build and ignored. It was stored as `last_read_at` and sent to every peer
// live: when a member read, Ghost Trail or not. Read state is a position.
type request struct {
	ConversationID    string `json:"conversation_id"`
	UserID            string `json:"user_id"`
	LastReadMessageID string `json:"last_read_message_id"`
}

// cursorDigest is what tells one advance from another under its key: the
// cursor it names. The key is by cursor value, and the client sends the same
// cursor again (reconcileReadState re-enqueues a cursor the server is behind
// on): the same request, answered as it was.
type cursorDigest struct {
	ConversationID    string `json:"conversation_id"`
	UserID            string `json:"user_id"`
	LastReadMessageID string `json:"last_read_message_id"`
}

// cursorBehind is the advance-only guard, one argument: the new position. It
// is judged on the OWN cursor, which every advance moves.
//
// A cursor whose position is unknown (NULL: a row from before 0068 whose
// message was already gone) counts as behind. The strict '>' could never be
// true against it, the cursor would freeze, and the device would count every
// later message as unread — a badge no read could ever clear. The new id is
// validated to exist in this conversation, so this only moves a cursor onto a
// real message.
const cursorBehind = `(
        last_read_message_id IS NULL
        OR last_read_seq IS NULL
        OR ? > last_read_seq
    )`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.UserID == "" || req.LastReadMessageID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id, user_id, last_read_message_id required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.UserID {
		oh.AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return
	}

	// Idempotency key is by-cursor-value: re-advancing to the same cursor is a
	// true no-op, so a repeat skips the wasted event fan-out.
	//
	// Right after auth, before the membership gate and the message lookup: an
	// advance that landed and is sent again is answered as it was, never
	// refused because the caller has left since.
	//
	// A dedup record may suppress duplicate SIDE-EFFECTS (events, pushes); it
	// must never suppress the CONVERGENT state write, or the record becomes a
	// source of permanent divergence. A Ghost Trail path once skipped the
	// cursor write while still recording the key: those keys were burned with
	// their effect never applied, and the cursor stayed NULL for good. The own
	// cursor is written in the same commit as the record, whoever reads.
	w, done := oh.BeginWrite("receipt.cursor.update", caller,
		oh.RequestKey(req.ConversationID, req.UserID, "cursor", req.LastReadMessageID),
		cursorDigest{req.ConversationID, req.UserID, req.LastReadMessageID})
	if done {
		return
	}
	if !oh.IsParticipant(req.ConversationID, req.UserID) {
		oh.AckError("AUTH_FORBIDDEN", "not a participant", false)
		return
	}

	// Defensive check: the cursor must point at a message that actually
	// belongs to this conversation. Without this, a malicious caller could
	// set last_read_message_id to a message_id from another conversation,
	// whose position is on another conversation's counter — the advance-only
	// guard would then compare two unrelated numbers.
	var msgRows []struct {
		MessageID  string `json:"message_id"`
		CreatedSeq *int64 `json:"created_seq"`
	}
	if !oh.DBQueryInto(
		`SELECT message_id, created_seq FROM messages
		 WHERE message_id = ? AND conversation_id = ? LIMIT 1`,
		[]interface{}{req.LastReadMessageID, req.ConversationID},
		&msgRows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the message the cursor names", true)
		return
	}
	if len(msgRows) == 0 {
		oh.AckError("VALIDATION_FAILED", "last_read_message_id not found in conversation", false)
		return
	}
	// Every message has a position since 0067 (message-create assigns it; the
	// migration filled the rest). One without is a server fault, not the
	// client's, and placing a cursor on it would lose the cursor's position.
	if msgRows[0].CreatedSeq == nil {
		oh.AckError("SERVER_ERROR", "message has no position in its conversation", false)
		return
	}
	position := *msgRows[0].CreatedSeq

	convTopic := "conversation/" + req.ConversationID
	feedTopic := "user/" + req.UserID + "/feed"

	eventData := map[string]interface{}{
		"conversation_id":      req.ConversationID,
		"user_id":              req.UserID,
		"last_read_message_id": req.LastReadMessageID,
		// Where the cursor IS: a device that does not hold that message (one
		// added after it was sent) cannot place it otherwise.
		"last_read_seq":    position,
		"server_timestamp": oh.NowMillis(),
	}
	// Wake-as-notification (IDs, NOT Extra). The client's SyncEngine treats a
	// WakeUp carrying `ids` as a notification and pulls the real row via
	// sync.deltas from the events log, exactly like message.new. Putting the
	// payload in `Extra` instead routed the client's hasFullPayload fast-path
	// to apply `data.<field>` (top-level) while the fields sat under
	// `data.extra` → the handler no-op'd, AND last_seq still advanced — so the
	// correct event was never re-fetched. That broke double-tick receipts.
	ids := map[string]string{
		"conversation_id":      req.ConversationID,
		"user_id":              req.UserID,
		"last_read_message_id": req.LastReadMessageID,
	}

	// THE CURSOR MOVES ONLY FORWARD, and an advance that moves nothing says
	// nothing: the guard — the stored own cursor behind the new one, read once
	// in the commit before anything changes — holds the write, its seq, its
	// event, its copies and the badge push. Refused, it is answered done with
	// `advanced: false` and no seq.
	behind := oh.Cond{
		SQL: `EXISTS (SELECT 1 FROM conversation_participants
		       WHERE conversation_id = ? AND user_id = ? AND ` + cursorBehind + `)`,
		Args: []interface{}{req.ConversationID, req.UserID, position},
	}
	applied := w.Applied()
	// The reader is an accepted, current member as the commit starts: a member
	// removed since the read above moves no cursor and tells nobody. A refusal
	// of that is said by name; a cursor that is not behind is still the quiet
	// `advanced: false`.
	guard := oh.AndCond(oh.MemberStands(req.ConversationID, caller), behind)
	// Hidden is decided by the commit, from the rows it commits on: a failed
	// settings read is a failed commit, retried by the outbox, never taken for
	// "not hidden"; and a flag turned on between the request and the commit
	// is the flag the commit obeys.
	hidden := oh.HiddenIn(req.UserID, req.ConversationID)

	set := []interface{}{req.LastReadMessageID, position}
	set = append(set, hidden.Args...)
	set = append(set, req.LastReadMessageID)
	set = append(set, hidden.Args...)
	set = append(set, position, req.ConversationID, req.UserID)

	// The conversation's copy, live "Seen by" and double ticks: owed only where
	// the reader is not hidden, read in this commit. A copy appended in the
	// commit, at the conversation's next seq, and woken after it — by this run,
	// a retry, or fanout-sweep.
	owe := w.OweToSelected(feedTopic,
		oh.Copy{Kind: oh.CopyEvent, EventType: "receipt.cursor.advanced", Data: eventData, IDs: ids},
		oh.Cond{SQL: `SELECT ? AS topic WHERE NOT ` + hidden.SQL,
			Args: append([]interface{}{convTopic}, hidden.Args...)})
	// And the cross-device badge sync: cursor-badge-sync triggers on the flat
	// `badges:cursor-advanced` topic, reads `user_id` and `conversation_id` from
	// `ids`, finds this read on the reader's own feed and fans out a silent push
	// naming it to every device of this user (no count: the server cannot know
	// the account's unread). Whoever reads, hidden or not: it goes to the
	// reader's own devices only, so a peer learns nothing from it. Only where
	// the cursor moved — the guard — or retries would hammer Apple's
	// content-available throttle (~30/h).
	// MUTATION (function_test.go, receipt-cursor-update-sql): dropped, or owed
	// only where the reader is visible — under Ghost Trail a public group read
	// on one device stays notified on the others.
	owe = append(owe, w.OwePushTrigger(feedTopic, "badges:cursor-advanced", "receipt.cursor.advanced", map[string]string{
		"user_id":         req.UserID,
		"conversation_id": req.ConversationID,
	})...)

	w.Commit(oh.Write{
		Home:  feedTopic,
		Guard: guard,
		Change: []oh.DBOp{oh.Exec(
			// The participant row's server_seq is the membership's axis and is
			// not moved by a read.
			`UPDATE conversation_participants
			    SET last_read_message_id = ?,
			        last_read_seq = ?,
			        published_read_message_id = CASE WHEN `+hidden.SQL+`
			                                         THEN published_read_message_id ELSE ? END,
			        published_read_seq = CASE WHEN `+hidden.SQL+`
			                                  THEN published_read_seq ELSE ? END
			  WHERE conversation_id = ?
			    AND user_id = ?
			    AND `+applied.SQL,
			append(set, applied.Args...)...,
		)},
		Event: w.Event(feedTopic, "receipt.cursor.advanced", eventData, ids, 0),
		Owe:   owe,
	}, oh.Done(map[string]interface{}{"advanced": true}),
		oh.MemberRefusal(req.ConversationID, caller, oh.Done(map[string]interface{}{"advanced": false})))
}
