// reaction-remove — handler for the `reaction.remove` op.
//
// The caller's reaction on a message goes, in one commit with its event, the
// message owner's feed copy and its record.
//
// Judged like an add, on the same value: a user holds one
// reaction per message and a remove takes whatever emoji stands, so a remove
// queued on a device that never saw another device change 👍 to ❤️ would take
// the ❤️. It is refused `stale_write` instead, and the decision it records
// outlives the reaction it removes.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ReactionID     string `json:"reaction_id"`
	MessageID      string `json:"message_id"`
	ConversationID string `json:"conversation_id"`
	UserID         string `json:"user_id"`
	Emoji          string `json:"emoji"`
	// Per-REQUEST idempotency token. OutboxFlusher mirrors the
	// outbox row's idempotency_key into `nonce` for every op
	// (OutboxFlusher.ts:405). Without it in the key below, the key is stable
	// per (message, user, emoji) — so the SAME emoji could be removed only
	// once per 30-day prune window; re-adding and removing it again silently
	// no-opped, returning ok without the DELETE or the event.
	Nonce string `json:"nonce"`
	// How far the deciding device had read the conversation topic.
	BaseSeq *uint64 `json:"base_seq"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.MessageID == "" || req.UserID == "" || req.Emoji == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id, message_id, user_id, emoji required", false)
		return
	}
	// The emoji rides the removal's event in plaintext, like the add's: bounded the same way.
	if problem := oh.ReactionEmojiProblem(req.Emoji); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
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

	// Right after auth, before anything the removal itself changed:
	// a removal that landed and is sent again is answered as it was — never
	// refused because the caller has left the conversation since. Its fields
	// joined so no two requests share a key (oh.RequestKey); a removal without
	// a nonce would share one record with every removal of that emoji, so it is
	// refused rather than keyed without one.
	if req.Nonce == "" {
		oh.AckReason("VALIDATION_FAILED", "request_key_required", false, nil)
		return
	}
	w, done := oh.BeginWrite("reaction.remove", caller,
		oh.RequestKey(req.MessageID, req.UserID, req.Emoji, "remove", req.Nonce), req)
	if done {
		return
	}
	if !oh.IsParticipant(req.ConversationID, req.UserID) {
		oh.AckError("AUTH_FORBIDDEN", "not a participant", false)
		return
	}

	// The message must belong to the claimed conversation. Without this a
	// non-participant could inject reaction.removed events (and inflate the
	// seq) on a foreign conversation topic. Mirror reaction-add. Its sender is
	// read here too: their feed is owed a copy in the removal's own commit.
	var mRows []struct {
		SenderID string `json:"sender_id"`
	}
	if !oh.DBQueryInto(
		`SELECT sender_id FROM messages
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
	// Mirror reaction-add: also the message owner's feed, so their chat-list
	// badge can decrement in real time even when they're not inside the
	// conversation. See reaction-add/function.go for the full rationale
	// (subscribers=0 on conversation/X while on chats list).
	owners := []string{}
	if owner := mRows[0].SenderID; owner != "" && owner != req.UserID {
		owners = append(owners, "user/"+owner+"/feed")
	}
	// What the request names. Its `server_seq` is the commit's, stamped inside
	// it, on every copy.
	eventData := map[string]interface{}{
		"message_id":       req.MessageID,
		"conversation_id":  req.ConversationID,
		"user_id":          req.UserID,
		"emoji":            req.Emoji,
		"server_timestamp": oh.NowMillis(),
	}
	ids := map[string]string{
		"message_id":      req.MessageID,
		"conversation_id": req.ConversationID,
		"user_id":         req.UserID,
		"emoji":           req.Emoji,
	}
	// One commit: the removal, its event, the owner's feed copy and its record
	// land together or not at all. Recorded after the fan-out, a
	// removal that committed and then lost its invocation was run again by the
	// retry — over a reaction added since; and a copy sent after the commit
	// was lost for good by a failure in between.
	d, ok := oh.Decide(caller, topic, "reaction", req.MessageID, []string{req.UserID}, req.BaseSeq)
	if !ok {
		return
	}
	applied := w.Applied()
	// The remover is an accepted, current member as the commit starts: a member removed since the read above is refused here.
	// A block does not hold it back: taking one's own reaction away retracts,
	// it reaches nobody with anything new.
	member := oh.MemberStands(req.ConversationID, caller)
	w.Commit(oh.Write{
		Home:  topic,
		Guard: oh.AndCond(member, d.Guard()),
		// Match on (message_id, user_id) only — emoji is no longer part of the
		// uniqueness key. The row may carry a different emoji if a concurrent
		// `reaction.add` arrived between the client's local intent and this
		// remove; either way the user's intent is "I have no reaction on this
		// message" — as of what its device knew, which the guard holds it to.
		//
		// The row stays, removed, at this commit's seq (migration 0135): the snapshot and the history page carry rows as they are,
		// and a device that missed this event learns the removal from them —
		// a deleted row told it nothing, and it kept the reaction. What the
		// reaction was goes: the emoji is blanked, so the row says only that
		// this user has no reaction here, as of this seq.
		Change: []oh.DBOp{
			oh.Exec(
				`UPDATE message_reactions
				 SET removed = 1, emoji = '', server_seq = `+oh.SeqRefSQL()+`, server_timestamp = ?
				 WHERE message_id = ? AND user_id = ? AND `+applied.SQL,
				append([]interface{}{topic, oh.NowMillis(), req.MessageID, req.UserID}, applied.Args...)...,
			),
			d.Record(w),
		},
		Event: w.Event(topic, "reaction.removed", eventData, ids, oh.StampServerSeq),
		Owe: w.OweTo(topic, oh.Copy{Kind: oh.CopyEvent, EventType: "reaction.removed", Data: eventData, IDs: ids,
			Stamp: oh.StampServerSeq}, owners),
	}, oh.Done(nil), oh.MemberRefusal(req.ConversationID, caller, d.Refusal()))
}
