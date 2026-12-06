// message-pin — handler for the `message.pin` op.
//
// Pins a MESSAGE inside a group thread for EVERYONE (chat-wide, synced), distinct
// from pinning a whole chat in the chat LIST (an account record).
// Two effects, in
// two parts:
//
//	Part A — the pin RECORD. INSERT message_pins + a `message.pinned` event on the
//	conversation topic. Receivers apply it into their local message_pins (banner).
//	Fanned to the conversation topic only: the banner materializes when the chat
//	is opened (conv sync.deltas catch-up), exactly like messages do.
//
//	Part B — the PUSH. A pin no longer creates a SYSTEM "X pinned a
//	message" message in the timeline (the pinned banner already shows what is
//	pinned, so the inline service line was redundant clutter). It fires ONLY a
//	push whose deep-link target is the PINNED message, so tapping it jumps to
//	that message exactly like tapping the banner. The push rides the same
//	messages:new → message-push-handler path, but the wake carries:
//	  - message_id = <pin_id>:pin — a UNIQUE dedup key so push_log (PK
//	    (message_id,user_id)) never collides with the pinned message's OWN
//	    original push (reusing the pinned id would be dedup-suppressed);
//	  - kind = message_pinned — the handler shapes the "X pinned a message" body
//	    and skips the (now nonexistent) notice-row lookup;
//	  - deep_link_message_id = the pinned message id — the tap target.
//
// Permission gate: OWNER/ADMIN (oh.IsAdmin already resolves a room's
// parent_group_id governance). A DM's pin never reaches the server:
// it is a deposit between the two (`pin.set`), so the participant gate
// a DM had here went with it.
//
// Taken only from a decider that knew the last pin or unpin of this message
// (oramahost/decisions.go): a pin queued on a device that
// never saw another admin's (or another device's) later unpin is refused
// `stale_write`, and the message stays unpinned everywhere.
package main

import (
	"time"

	oh "anchat/serverless/oramahost"
)

type request struct {
	PinID          string `json:"pin_id"`
	ConversationID string `json:"conversation_id"`
	MessageID      string `json:"message_id"`
	PinnedBy       string `json:"pinned_by"`
	PinnedAt       string `json:"pinned_at"` // ISO-8601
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
	if req.PinID == "" || req.ConversationID == "" || req.MessageID == "" ||
		req.PinnedBy == "" || req.PinnedAt == "" {
		oh.AckError("VALIDATION_FAILED", "pin_id, conversation_id, message_id, pinned_by, pinned_at required", false)
		return
	}
	// Stored and announced as sent.
	if problem := oh.StampProblem("pinned_at", req.PinnedAt, time.Now()); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.PinnedBy {
		oh.AckError("AUTH_FORBIDDEN", "pinned_by must match caller", false)
		return
	}

	// Right after auth, before anything the pin itself changed: a pin
	// that landed and is sent again is answered as it was — never refused
	// because the caller is no longer an admin, or the message was deleted
	// since.
	w, done := oh.BeginWrite("message.pin", caller, req.PinID, req)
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

	// Permission gate: an admin of the governing conversation.
	if !oh.IsAdmin(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "only an admin can pin a message", false)
		return
	}

	// The target message must exist in this conversation and not be deleted.
	var msgRows []struct {
		C int `json:"c"`
	}
	if !oh.DBQueryInto(
		`SELECT 1 AS c FROM messages
		 WHERE message_id = ? AND conversation_id = ? AND deleted_at IS NULL LIMIT 1`,
		[]interface{}{req.MessageID, req.ConversationID}, &msgRows,
	) || len(msgRows) == 0 {
		oh.AckError("NOT_FOUND", "message not found in this conversation", false)
		return
	}

	convTopic := "conversation/" + req.ConversationID
	// One value per message, its two halves (pin, unpin) one decision.
	d, ok := oh.Decide(caller, convTopic, "message-pin", req.MessageID, nil, req.BaseSeq)
	if !ok {
		return
	}
	pinEvent := map[string]interface{}{
		"pin_id":          req.PinID,
		"conversation_id": req.ConversationID,
		"message_id":      req.MessageID,
		"pinned_by":       req.PinnedBy,
		"pinned_at":       req.PinnedAt,
	}
	pinIDs := map[string]string{
		"pin_id":          req.PinID,
		"conversation_id": req.ConversationID,
		"message_id":      req.MessageID,
		"pinned_by":       req.PinnedBy,
	}

	// ===== Part B: the PUSH (no timeline SYSTEM notice) =====================
	// One push wake on messages:new. The handler does its OWN recipient
	// selection + device fan-out, so no participant/device gathering is needed
	// here. The wake carries a unique dedup id + the deep-link target so the
	// tap jumps to the pinned message (like the banner) with correct dedup.
	// Its seq is the pin's own: the trigger topic takes none (oh.OwePushTrigger).
	push := w.OwePushTrigger(convTopic, "messages:new", "message.new", map[string]string{
		"message_id":           req.PinID + ":pin",
		"conversation_id":      req.ConversationID,
		"sender_id":            req.PinnedBy,
		"kind":                 "message_pinned",
		"deep_link_message_id": req.MessageID,
	})

	// ===== Part A: the pin RECORD + message.pinned event ====================
	// One commit with the push it owes: the pin, its event, the trigger and
	// its record land together or not at all.
	//
	// A message is pinned once (UNIQUE (conversation_id, message_id)): the pin
	// applies only to a message not pinned yet — its guard, read once in the
	// commit. A message pinned already, by another admin or another device, is
	// pinned as this request asked: answered as done, with no seq, nothing
	// announced. The old ON CONFLICT DO NOTHING was unchecked, so the event and
	// the push went out under this request's pin_id for a pin that never
	// landed. The pin's id is the client's, and a plain INSERT: an id another
	// pin holds fails the commit, refused CONFLICT `taken`.
	//
	// And only from a decider that knew the last decision on this message's pin. A message pinned already is told so first — pinned as asked,
	// however stale the request — and only a pin that would land is judged.
	notPinned := oh.Cond{
		SQL:  `NOT EXISTS (SELECT 1 FROM message_pins WHERE conversation_id = ? AND message_id = ?)`,
		Args: []interface{}{req.ConversationID, req.MessageID},
	}
	applied := w.Applied()
	// The right to pin, judged in the commit: an
	// accepted, current OWNER or ADMIN of the governing conversation, refused by
	// its own name.
	right := oh.AdminStands(req.ConversationID, caller)
	refused := oh.AdminRefusal(req.ConversationID, caller,
		d.RefusalOr(notPinned, oh.Done(map[string]interface{}{"pin_id": req.PinID, "already_pinned": true})))
	w.Commit(oh.Write{
		Home:  convTopic,
		Guard: oh.AndCond(right, d.Within(notPinned)),
		Change: []oh.DBOp{
			oh.Exec(
				`INSERT INTO message_pins
				   (pin_id, conversation_id, message_id, pinned_by, pinned_at, server_seq)
				 SELECT ?, ?, ?, ?, ?, `+oh.SeqRefSQL()+`
				 WHERE `+applied.SQL,
				append([]interface{}{req.PinID, req.ConversationID, req.MessageID, req.PinnedBy, req.PinnedAt, convTopic},
					applied.Args...)...,
			),
			d.Record(w),
		},
		Event: w.Event(convTopic, "message.pinned", pinEvent, pinIDs, oh.StampServerSeq),
		Owe:   push,
	}, oh.Done(map[string]interface{}{"pin_id": req.PinID}), refused)
}
