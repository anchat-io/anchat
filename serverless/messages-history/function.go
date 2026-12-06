// messages-history — handler for `messages.history`. READ side.
//
// A positional interval of a conversation's messages: older than a position
// (scroll-back), newer than one (filling the way back to the newest), around a
// message (a jump), or the newest: a paged history read
// from a position. The client writes
// the page into local SQLite (local-first: written locally, rendered from
// local) and records the interval as held.
//
// Wire contract (src/infrastructure/sync/messageHistory.ts):
//
//	Request:  { conversation_id, device_id, limit?,
//	            before_seq? | after_seq? | around_message_id? }
//	Response: { messages: [...], receipts, reactions, message_pins,
//	            pinned_messages, from_seq, to_seq }
//
// Positional: every bound and every order is on `created_seq`, the
// conversation topic's seq at which the message was created — the axis the
// client's ranges and its read cursor are defined on. It used to page on
// (sent_at, message_id), the sender's clock: a message written offline
// yesterday and placed today sat on a page with yesterday's, and no page could
// say which positions it covered.
//
// `from_seq`/`to_seq` is the claim the client writes: EVERY message of the
// conversation in [from_seq, to_seq] that this member may read is on the page.
// `from_seq = 0` is the start of what this member may read. `to_seq =
// from_seq - 1` is an interval with nothing in it.
package main

import (
	"strings"

	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	// BeforeSeq asks for the page of messages placed BELOW this position
	// (scroll-back to a gap's upper edge). Absent with the other two: the
	// newest page.
	BeforeSeq *uint64 `json:"before_seq,omitempty"`
	// AfterSeq asks for the page placed ABOVE this position: the way back from
	// a jump towards the newest messages, or the first unread page.
	AfterSeq *uint64 `json:"after_seq,omitempty"`
	// AroundMessageID asks for a window CENTRED on one message, for a jump to a
	// message the client does not hold — one round trip regardless of age.
	AroundMessageID string `json:"around_message_id,omitempty"`
	Limit           int    `json:"limit,omitempty"`
	// DeviceID is REQUIRED — "" for an install that has not provisioned yet.
	// A pointer so an absent field is told apart from that: an old client that
	// does not send it is refused rather than served a removed device's history
	// (oramahost.DeviceSyncFloor).
	DeviceID *string `json:"device_id"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	if req.ConversationID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id required", false)
		return
	}
	if req.DeviceID == nil {
		oh.AckError("VALIDATION_FAILED", "device_id required (empty for an unprovisioned install)", false)
		return
	}
	// Only a participant may read the conversation's history.
	if !oh.IsParticipant(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "not a participant", false)
		return
	}

	// A device its account removed is served nothing (oh.DeviceSyncFloor). The
	// join floor and the device floor that stood here left the server with the
	// private groups (migration 0212): every conversation it holds is an
	// archive, whose whole history every member on every device is promised.
	device, ok := oh.DeviceSyncFloor(caller, *req.DeviceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "device lookup failed", true)
		return
	}
	if device.Revoked {
		oh.AckError("DEVICE_REVOKED", "this device was removed from the account", false)
		return
	}
	if req.Limit <= 0 || req.Limit > 100 {
		req.Limit = 50
	}

	modes := 0
	if req.BeforeSeq != nil {
		modes++
	}
	if req.AfterSeq != nil {
		modes++
	}
	if req.AroundMessageID != "" {
		modes++
	}
	if modes > 1 {
		oh.AckError("VALIDATION_FAILED", "at most one of before_seq, after_seq, around_message_id", false)
		return
	}

	var anchorSeq uint64
	if req.AroundMessageID != "" {
		var anchor []struct {
			CreatedSeq uint64 `json:"created_seq"`
		}
		oh.DBQueryInto(
			`SELECT created_seq FROM messages
			 WHERE message_id = ? AND conversation_id = ? AND deleted_at IS NULL
			   AND `+servedSQL+`
			 LIMIT 1`,
			[]interface{}{req.AroundMessageID, req.ConversationID}, &anchor,
		)
		if len(anchor) == 0 {
			// Deleted, or never in this conversation. NOT_FOUND rather than an
			// empty page: the caller asked to be taken somewhere specific, and
			// "here are some other messages" is not an answer to that.
			oh.AckError("NOT_FOUND", "message not found in this conversation", false)
			return
		}
		anchorSeq = anchor[0].CreatedSeq
	}

	page, err := readPage(req, anchorSeq)
	if err != nil {
		oh.AckDBError("history read failed", err)
		return
	}
	messages := page.messages

	// Receipts + reactions for this page (parity with sync.backfill), so the
	// older messages render with correct read state + reactions.
	var receipts, reactions []map[string]interface{}
	if len(messages) > 0 {
		mph := make([]string, 0, len(messages))
		mArgs := make([]interface{}, 0, len(messages))
		for _, m := range messages {
			if id, ok := m["message_id"].(string); ok {
				mph = append(mph, "?")
				mArgs = append(mArgs, id)
			}
		}
		in := strings.Join(mph, ",")
		_ = oh.DBQueryBatchIntoConsistency(
			[]oh.DBOp{oh.Query(`SELECT * FROM message_receipts WHERE message_id IN (`+in+`)`, mArgs...)},
			[]interface{}{&receipts},
			"none",
		)
		_ = oh.DBQueryBatchIntoConsistency(
			[]oh.DBOp{oh.ReactionsOfMessagesOp(mArgs)},
			[]interface{}{&reactions},
			"none",
		)
	}

	// Ship the conversation's message_pins + the pinned messages' rows so
	// a scroll-back / reconcile on a group with an OLD pinned message resolves the
	// banner. The message.pinned event and the pinned message can both be pruned
	// past the 7d window and were carried by no snapshot path. Conversation-scoped
	// (pins are chat-wide); cheap; idempotent on the client.
	var messagePins, pinnedMessages []map[string]interface{}
	_ = oh.DBQueryBatchIntoConsistency(
		// A pin to a message that is not served is a pointer into nothing: the
		// banner renders and the row behind it never arrives — a skeleton by
		// another route. Judged on the message it points at, exactly like the
		// rows below.
		[]oh.DBOp{oh.Query(
			`SELECT p.* FROM message_pins p
			 JOIN messages m ON m.message_id = p.message_id AND m.conversation_id = p.conversation_id
			 WHERE p.conversation_id = ? AND `+servedSQLm+``,
			args(req.ConversationID)...)},
		[]interface{}{&messagePins},
		"none",
	)
	_ = oh.DBQueryBatchIntoConsistency(
		[]oh.DBOp{oh.Query(
			`SELECT `+oh.MessageColumnsM+` FROM messages m
			 JOIN message_pins p ON p.message_id = m.message_id AND p.conversation_id = m.conversation_id
			 WHERE p.conversation_id = ? AND m.deleted_at IS NULL
			   AND `+servedSQLm+``, args(req.ConversationID)...)},
		[]interface{}{&pinnedMessages},
		"none",
	)

	// What the storage network has released, on each message served:
	// a history page is written by the same device-side writer as the snapshot.
	if err := oh.AttachUnpinnedAttachments(messages, pinnedMessages); err != nil {
		oh.AckDBError("history released-attachments read failed", err)
		return
	}

	oh.AckOk(map[string]interface{}{
		"messages":        messages,
		"receipts":        receipts,
		"reactions":       reactions,
		"message_pins":    messagePins,
		"pinned_messages": pinnedMessages,
		"from_seq":        page.from,
		"to_seq":          page.to,
	})
}

// historyPage is one answer: its messages, newest first, and the interval of
// positions they cover.
type historyPage struct {
	messages []map[string]interface{}
	from     uint64
	to       uint64
}

// The topic's tip — the highest seq allocated on it. Read FIRST in the page's
// batch: a message's position is allocated in the commit that writes the
// message, so every message placed at or below the tip read here is visible to
// the reads that follow it in the same batch, on the same node. Read after
// them, a message committed in between would be claimed and not served.
const tipSQL = `SELECT next_seq FROM event_seq WHERE topic = ?`

const pageSQLNewest = `SELECT ` + oh.MessageColumns + ` FROM messages
	 WHERE conversation_id = ? AND deleted_at IS NULL
	   AND ` + servedSQL + `
	 ORDER BY created_seq DESC
	 LIMIT ?`

const pageSQLBelow = `SELECT ` + oh.MessageColumns + ` FROM messages
	 WHERE conversation_id = ? AND deleted_at IS NULL
	   AND ` + servedSQL + `
	   AND created_seq < ?
	 ORDER BY created_seq DESC
	 LIMIT ?`

const pageSQLAtOrBelow = `SELECT ` + oh.MessageColumns + ` FROM messages
	 WHERE conversation_id = ? AND deleted_at IS NULL
	   AND ` + servedSQL + `
	   AND created_seq <= ?
	 ORDER BY created_seq DESC
	 LIMIT ?`

const pageSQLAbove = `SELECT ` + oh.MessageColumns + ` FROM messages
	 WHERE conversation_id = ? AND deleted_at IS NULL
	   AND ` + servedSQL + `
	   AND created_seq > ?
	 ORDER BY created_seq ASC
	 LIMIT ?`

// readPage reads the page the request asks for, in one batch on one node, and
// works out the interval it covers.
func readPage(req request, anchorSeq uint64) (historyPage, error) {
	topic := "conversation/" + req.ConversationID
	var tip []struct {
		NextSeq uint64 `json:"next_seq"`
	}
	var down, up []map[string]interface{}
	ops := []oh.DBOp{oh.Query(tipSQL, topic)}
	dests := []interface{}{&tip}
	half := req.Limit / 2
	switch {
	case req.AroundMessageID != "":
		// The older half INCLUDES the anchor, the newer half does not, so the
		// anchor appears exactly once. One more of each is the has-more probe.
		ops = append(ops,
			oh.Query(pageSQLAtOrBelow, args(req.ConversationID, anchorSeq, half+1)...),
			oh.Query(pageSQLAbove, args(req.ConversationID, anchorSeq, half+1)...))
		dests = append(dests, &down, &up)
	case req.AfterSeq != nil:
		ops = append(ops, oh.Query(pageSQLAbove, args(req.ConversationID, *req.AfterSeq, req.Limit+1)...))
		dests = append(dests, &up)
	case req.BeforeSeq != nil:
		ops = append(ops, oh.Query(pageSQLBelow, args(req.ConversationID, *req.BeforeSeq, req.Limit+1)...))
		dests = append(dests, &down)
	default:
		ops = append(ops, oh.Query(pageSQLNewest, args(req.ConversationID, req.Limit+1)...))
		dests = append(dests, &down)
	}
	// consistency:"none" — historical read, follower-local is fine; the gateway
	// auto-degrade gate covers apply-lag, and the whole batch is answered by one
	// node, which is what makes the tip and the rows one state.
	if err := oh.DBQueryBatchIntoConsistency(ops, dests, "none"); err != nil {
		return historyPage{}, err
	}
	var tipSeq uint64
	if len(tip) > 0 {
		tipSeq = tip[0].NextSeq
	}

	downLimit, upLimit := req.Limit, req.Limit
	if req.AroundMessageID != "" {
		downLimit, upLimit = half, half
		if downLimit == 0 {
			downLimit = 1 // the anchor itself
		}
	}
	downFull := len(down) > downLimit
	if downFull {
		down = down[:downLimit]
	}
	upFull := len(up) > upLimit
	if upFull {
		up = up[:upLimit]
	}

	var p historyPage
	// One list, newest first, as every client reader expects.
	for i := len(up) - 1; i >= 0; i-- {
		p.messages = append(p.messages, up[i])
	}
	p.messages = append(p.messages, down...)

	// The lower end: the lowest position served when more lie below it, else
	// the start of what this member may read.
	switch {
	case req.AfterSeq != nil:
		p.from = *req.AfterSeq + 1
	case downFull:
		p.from = seqOf(down[len(down)-1])
	default:
		p.from = 0
	}
	// The upper end: the highest position served when more lie above it; the
	// page's own bound when it was asked for one below; else the tip — nothing
	// was placed between the newest message served and it. Never below a row
	// that was served: a message the batch saw is at most the tip it saw.
	switch {
	case req.BeforeSeq != nil:
		if *req.BeforeSeq == 0 {
			p.to = 0
		} else {
			p.to = *req.BeforeSeq - 1
		}
	case upFull:
		p.to = seqOf(up[len(up)-1])
	default:
		p.to = tipSeq
		for _, m := range p.messages {
			if s := seqOf(m); s > p.to {
				p.to = s
			}
		}
		if req.AroundMessageID != "" && anchorSeq > p.to {
			p.to = anchorSeq
		}
	}
	// Asked for what lies past the newest message: an interval with nothing in
	// it, said as one ([from, from-1]) rather than as a claim the client would
	// have to refuse.
	if p.to+1 < p.from {
		p.to = p.from - 1
	}
	return p, nil
}

// seqOf reads a served row's position (JSON numbers decode as float64).
func seqOf(m map[string]interface{}) uint64 {
	switch v := m["created_seq"].(type) {
	case float64:
		return uint64(v)
	case int64:
		return uint64(v)
	case uint64:
		return v
	}
	return 0
}

// servedSQL is the one predicate every message read here carries:
// `server_seq IS NOT NULL` excludes an unsynced row, and positions start at 1.
// It was the join and device floor (`created_seq > ?`)
// until the private groups left the server: both were zero for the
// archive conversations that remain, so no argument rides with it any more.
const servedSQL = `server_seq IS NOT NULL AND created_seq > 0`
const servedSQLm = `m.server_seq IS NOT NULL AND m.created_seq > 0`

// args places `lead` before `rest`, the order every query here writes its
// predicates in.
func args(lead interface{}, rest ...interface{}) []interface{} {
	return append([]interface{}{lead}, rest...)
}
