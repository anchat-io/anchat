// reaction-add — handler for the `reaction.add` op.
//
// One reaction = one row per (message_id, user_id). Changing emoji is an
// UPSERT that replaces emoji + reaction_id + created_at on the existing
// row. The UNIQUE (message_id, user_id) constraint enforces single-row
// semantics. A retry is answered from the reaction's record; its id
// is the client's, and the upsert never takes another row's: an id another
// reaction holds fails the commit, refused CONFLICT `taken`.
//
// OVERWRITING, NOT SET-LIKE. A user holds one reaction per
// message: an add replaces whatever emoji stands, and a remove removes it. So
// two devices of one account reacting to the same message overwrite each
// other, and the add is taken only from a device that knew the last add or
// remove of this user's reaction on this message (oramahost/decisions.go): one
// queued offline before another device changed 👍 to ❤️ is refused
// `stale_write`, and ❤️ stays. A change of emoji on one device is a remove and
// an add in one decision, the add the same device's next word: it applies.
package main

import (
	"time"

	oh "anchat/serverless/oramahost"
)

type request struct {
	ReactionID     string `json:"reaction_id"`
	MessageID      string `json:"message_id"`
	ConversationID string `json:"conversation_id"`
	UserID         string `json:"user_id"`
	Emoji          string `json:"emoji"`
	CreatedAt      string `json:"created_at"`
	// How far the deciding device had read the conversation topic when the
	// user decided: a pointer, because 0 ("had read nothing") is
	// an answer and absent is not.
	BaseSeq *uint64 `json:"base_seq"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ReactionID == "" || req.MessageID == "" || req.ConversationID == "" ||
		req.UserID == "" || req.Emoji == "" {
		oh.AckError("VALIDATION_FAILED", "reaction_id, message_id, conversation_id, user_id, emoji required", false)
		return
	}
	// The emoji is the reaction's one plaintext, on every member's events; the time is stored and shown as sent. Each
	// refused for good: a value wrong now is wrong on every send.
	if problem := oh.ReactionEmojiProblem(req.Emoji); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
		return
	}
	if problem := oh.StampProblem("created_at", req.CreatedAt, time.Now()); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
		return
	}
	// A reaction's id is a UUID, as every client makes it. It is the row's
	// key on every member's device, and a device names a removal it learns of
	// without the row by a derived id of another form (MessageReactionRepository
	// .deleteFromSync): an id a client chose freely could take that name, and
	// the add would then fail on every device that holds the removal — and
	// stop that conversation's sync there.
	if !oh.IsUUID(req.ReactionID) {
		oh.AckError("VALIDATION_FAILED", "reaction_id must be a UUID", false)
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

	// Right after auth, before anything the reaction itself changed:
	// a reaction that landed and is sent again is answered as it was — never
	// refused because the caller has left the conversation since.
	w, done := oh.BeginWrite("reaction.add", caller, req.ReactionID, req)
	if done {
		return
	}
	if !oh.IsParticipant(req.ConversationID, req.UserID) {
		oh.AckError("AUTH_FORBIDDEN", "not a participant", false)
		return
	}

	// The message must belong to the claimed conversation. Without this a
	// participant of conversation A could write a reaction against a
	// message_id from conversation B they are not in (cross-conversation
	// IDOR). Mirrors the receipt-cursor-update guard.
	var mRows []struct {
		C int `json:"c"`
	}
	if !oh.DBQueryInto(
		`SELECT 1 AS c FROM messages
		 WHERE message_id = ? AND conversation_id = ? LIMIT 1`,
		[]interface{}{req.MessageID, req.ConversationID},
		&mRows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the message", true)
		return
	}
	if len(mRows) == 0 {
		oh.AckError("VALIDATION_FAILED", "message_id not found in conversation", false)
		return
	}

	topic := "conversation/" + req.ConversationID
	ids := map[string]string{
		"reaction_id":     req.ReactionID,
		"message_id":      req.MessageID,
		"conversation_id": req.ConversationID,
		"user_id":         req.UserID,
		"emoji":           req.Emoji,
	}
	// The reaction as the upsert leaves its row, with its conversation, built
	// inside the commit. Its `server_seq` is the commit's, stamped there, on
	// every copy.
	const reacted = `FROM message_reactions r JOIN messages m ON m.message_id = r.message_id
	                 WHERE r.message_id = ? AND r.user_id = ?`
	payload := `json_set(` + oh.ReactionJSON("r") + `, '$.conversation_id', m.conversation_id)`

	// The value is this user's reaction on this message (the field is the
	// user: another member's reaction is another value).
	d, ok := oh.Decide(caller, topic, "reaction", req.MessageID, []string{req.UserID}, req.BaseSeq)
	if !ok {
		return
	}
	applied := w.Applied()
	// The reactor is an accepted, current member: judged
	// in the commit, so a member removed since the read above is refused here,
	// by its own name. (A DM's reaction is a deposit: the
	// block a DM closed it on is the blocker's own record now.)
	may := oh.MemberStands(req.ConversationID, caller)

	// One commit: the reaction, its event, the owner's feed copy and its
	// record land together or not at all. The copy used to follow
	// the commit, so a failure in between lost it for good — the retry was
	// answered from the record.
	//
	// The copy is the message owner's feed, so their chat-list badge updates in
	// real time even when they're not subscribed to the conversation topic
	// (i.e. sitting on the chats list, not inside the chat). Without it the
	// receiver sees subscribers=0 on the conversation wake, the event never
	// gets applied locally, and the badge only appears after they enter+exit
	// the chat (triggering a sync.deltas catch-up). Never one's own reaction.
	w.Commit(oh.Write{
		Home:  topic,
		Guard: oh.AndCond(may, d.Guard()),
		Change: []oh.DBOp{
			oh.Exec(
				`INSERT INTO message_reactions
				   (reaction_id, message_id, user_id, emoji, created_at, server_seq, server_timestamp)
				 SELECT ?, ?, ?, ?, ?, `+oh.SeqRefSQL()+`, ? WHERE `+applied.SQL+`
				 ON CONFLICT(message_id, user_id) DO UPDATE SET
				   reaction_id      = excluded.reaction_id,
				   emoji            = excluded.emoji,
				   created_at       = excluded.created_at,
				   server_seq       = excluded.server_seq,
				   server_timestamp = excluded.server_timestamp,
				   removed          = 0`,
				append([]interface{}{
					req.ReactionID,
					req.MessageID,
					req.UserID,
					req.Emoji,
					req.CreatedAt,
					topic,
					oh.NowMillis(),
				}, applied.Args...)...,
			),
			d.Record(w),
		},
		Event: w.EventFrom(topic, "reaction.added", payload, reacted,
			[]interface{}{req.MessageID, req.UserID}, ids, oh.StampServerSeq),
		Owe: w.OweRows(topic, oh.Copy{Kind: oh.CopyEvent, EventType: "reaction.added", IDs: ids,
			Stamp: oh.StampServerSeq}, oh.RowData{
			Topic: `'user/' || m.sender_id || '/feed'`,
			JSON:  payload,
			From:  reacted + ` AND m.sender_id IS NOT NULL AND m.sender_id != '' AND m.sender_id != r.user_id`,
			Args:  []interface{}{req.MessageID, req.UserID},
		}),
	}, oh.Done(map[string]interface{}{"reaction_id": req.ReactionID}),
		oh.MemberWriteRefusal(req.ConversationID, caller, d.Refusal()))
}
