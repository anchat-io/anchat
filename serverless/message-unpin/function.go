// message-unpin — handler for the `message.unpin` op.
//
// Removes a message pin for EVERYONE. Silent: no SYSTEM notice, no push (the
// locked plan notifies on pin, stays quiet on unpin). Emits a `message.unpinned`
// event on the conversation topic; receivers delete the local message_pins row
// and refresh the banner.
//
// Same permission gate as message-pin: OWNER/ADMIN (oh.IsAdmin resolves a
// room's parent-group governance). A DM's unpin is a deposit
// (`pin.set`): the participant gate a DM had here went with it.
//
// Judged like a pin, on the same value: an unpin queued on a
// device that never saw another decider's later pin is refused `stale_write`,
// and the decision it records outlives the row it deletes.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	MessageID      string `json:"message_id"`
	UnpinnedBy     string `json:"unpinned_by"`
	// The outbox row's idempotency key, the same on every retry of this unpin
	// (OutboxFlusher sets it): the request key of its record.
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
	if req.ConversationID == "" || req.MessageID == "" || req.UnpinnedBy == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id, message_id, unpinned_by required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.UnpinnedBy {
		oh.AckError("AUTH_FORBIDDEN", "unpinned_by must match caller", false)
		return
	}

	// Right after auth, before anything the unpin itself changed:
	// a replay is answered as done, never refused because the caller is no
	// longer an admin, and never removes a pin made again in between. The
	// request key is the outbox row's nonce; BeginWrite refuses an unpin
	// without one.
	w, done := oh.BeginWrite("message.unpin", caller, req.Nonce, req)
	if done {
		return
	}

	// Conversation must exist: an unknown one is NOT_FOUND, never a refusal.
	var convRows []struct {
		ConversationType string `json:"conversation_type"`
	}
	if !oh.DBQueryInto(
		`SELECT conversation_type FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{req.ConversationID}, &convRows,
	) || len(convRows) == 0 {
		oh.AckError("NOT_FOUND", "conversation not found", false)
		return
	}
	if !oh.IsAdmin(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "only an admin can unpin a message", false)
		return
	}

	// One commit: the unpin, its event and its record land together or not at
	// all. An unpin of a pin already gone removes nothing and its event drops
	// a row no receiver holds — the same outcome either way; its one guard is
	// the decision: it knew the last pin or unpin of the message.
	home := "conversation/" + req.ConversationID
	d, ok := oh.Decide(caller, home, "message-pin", req.MessageID, nil, req.BaseSeq)
	if !ok {
		return
	}
	applied := w.Applied()
	// The right to unpin, judged in the commit: an accepted,
	// current OWNER or ADMIN of the governing conversation.
	right := oh.AdminStands(req.ConversationID, caller)
	refused := oh.AdminRefusal(req.ConversationID, caller, d.Refusal())
	w.Commit(oh.Write{
		Home:  home,
		Guard: oh.AndCond(right, d.Guard()),
		Change: []oh.DBOp{
			oh.Exec(
				`DELETE FROM message_pins WHERE conversation_id = ? AND message_id = ? AND `+applied.SQL,
				append([]interface{}{req.ConversationID, req.MessageID}, applied.Args...)...,
			),
			d.Record(w),
		},
		Event: w.Event(home, "message.unpinned", map[string]interface{}{
			"conversation_id": req.ConversationID,
			"message_id":      req.MessageID,
			"unpinned_by":     req.UnpinnedBy,
		}, map[string]string{
			"conversation_id": req.ConversationID,
			"message_id":      req.MessageID,
			"unpinned_by":     req.UnpinnedBy,
		}, 0),
	}, oh.Done(map[string]interface{}{"conversation_id": req.ConversationID, "message_id": req.MessageID}), refused)
}
