// mailbox-ack — handler for the `mailbox.ack` op (a selective
// acknowledgement).
//
// The calling device has taken the deposits of a WINDOW of its mailbox,
// `after_seq < seq ≤ through_seq`, into its own database — all but the ones it
// cannot judge yet (`held`: its sender's roster not verified, its session not
// landed, a group's key not arrived). The window is deleted except the held
// seqs, which stay under the mailbox's own retention (mailbox-prune, 30 days)
// and are read again by position (`mailbox.pull {seqs}`) when their fact
// arrives. `release` names held deposits of earlier windows that are now
// settled (opened, dropped by name, blocked, expired): deleted too.
//
// The server learns positions only, as before: never a sender, never why.
//
// Idempotent — an ack sent again deletes nothing more. A position the mailbox
// has not reached yet (`through_seq >= next_seq`) is refused by name
// (`ack_ahead`): a device acknowledging deposits that do not exist has its
// cursor wrong, and deleting the next ones as they come would lose them. A
// malformed list is refused by name (`held`, `release`). A listed seq the
// mailbox no longer holds is not: the prune may take a held deposit between the
// device's read and its ack, and the device learns it by name at its next read.
//
// THE ACK NAMES ITS MAILBOX (`mailbox_id`, required). The
// window is positions of the mailbox the device READ it from; positions of one
// mailbox say nothing of another's. A device whose mailbox was replaced (its
// account's mailboxes purged, the device admitted again under the same id) and
// that sends a window it still owes the old one is refused by name
// (MAILBOX_REPLACED) and deletes nothing: acted on the new mailbox, the window
// would delete deposits the device has never read. Its next pull sees the new
// mailbox and starts it from its first position.
//
// AN ACK REFUNDS THE DOORS (oramahost/mailboxrefund.go). Each
// deposit it deletes was charged to its door's counter in the mailbox
// (`mailbox_door_stored`); the deposit row keeps only a REFUND, which maps back
// to the counter under the namespace secret MAILBOX_REFUND_KEY. The rows the
// ack would delete are read first, grouped by counter, and in the commit each
// counter is lowered by its deposits STILL THERE (its count by one each, its
// classes by each row's `size_class`), before the delete: an ack or
// a prune that took some between the read and the commit refunds them once,
// there. No key: NAMESPACE_MISCONFIGURED, retryable, nothing deleted.
//
// AN ACK DECIDES NOTHING ABOUT THE PUSH: every urgent
// deposit pushes (oramahost/mailboxwake.go). It used to re-arm a "one push per
// batch" gate; an iPhone with its app closed never acks, so after one push
// its second message stayed silent, and the gate went.
package main

import (
	oh "anchat/serverless/oramahost"
)

const (
	nextSeqSQL = `SELECT next_seq FROM mailbox_seq WHERE mailbox_id = ?`
	// ackDeleteSQL deletes the window but the held seqs, and the released seqs,
	// and only while the mailbox has reached the window's end: the commit holds
	// the check the read made. Args: the mailbox, after, through, the held seqs
	// (one JSON array), the released seqs (one JSON array), through, the mailbox.
	ackDeleteSQL = `DELETE FROM deposits WHERE mailbox_id = ?
	   AND ((seq > ? AND seq <= ? AND seq NOT IN (SELECT value FROM json_each(?)))
	        OR seq IN (SELECT value FROM json_each(?)))
	   AND ? < (SELECT next_seq FROM mailbox_seq WHERE mailbox_id = ?)`
	// ackRowsSQL reads what ackDeleteSQL deletes, with each deposit's refund.
	// Args: as ackDeleteSQL's first five, and the mailbox again.
	ackRowsSQL = `SELECT ? AS mailbox_id, seq, deposit_id, refund FROM deposits WHERE mailbox_id = ?
	   AND ((seq > ? AND seq <= ? AND seq NOT IN (SELECT value FROM json_each(?)))
	        OR seq IN (SELECT value FROM json_each(?)))`
)

type request struct {
	MailboxID  string  `json:"mailbox_id"`
	AfterSeq   *int64  `json:"after_seq"`
	ThroughSeq *int64  `json:"through_seq"`
	Held       []int64 `json:"held"`
	Release    []int64 `json:"release"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// MUTATION: the mailbox not named — a window owed a replaced mailbox deletes
	//   the new one's unread deposits.
	if !oh.IsHex32(req.MailboxID) {
		oh.AckReason("VALIDATION_FAILED", "mailbox_id", false, nil)
		return
	}
	if req.ThroughSeq == nil || *req.ThroughSeq < 1 {
		oh.AckReason("VALIDATION_FAILED", "through_seq", false, nil)
		return
	}
	through := *req.ThroughSeq
	// MUTATION: after_seq defaulted to 0 — an ack from a build that names no
	// window deletes every held deposit below it.
	if req.AfterSeq == nil || *req.AfterSeq < 0 || *req.AfterSeq > through {
		oh.AckReason("VALIDATION_FAILED", "after_seq", false, nil)
		return
	}
	after := *req.AfterSeq
	// Both lists are required (an empty one says "none"): an absent `held` is a
	// client that does not know the contract, never "nothing held".
	// MUTATION: a held seq outside the window accepted — it reads as kept and is
	//   deleted, or keeps a deposit the device never saw.
	if req.Held == nil || !oh.SeqList(req.Held, after+1, through, oh.MailboxAckMaxListed) {
		oh.AckReason("VALIDATION_FAILED", "held", false, nil)
		return
	}
	// MUTATION: a release inside the window accepted — a held seq listed in both
	//   lists is deleted while the device holds it as waiting.
	if req.Release == nil || !oh.SeqList(req.Release, 1, after, oh.MailboxAckMaxListed) {
		oh.AckReason("VALIDATION_FAILED", "release", false, nil)
		return
	}
	mailboxID, ok := oh.RequireOwnMailbox(caller)
	if !ok {
		return
	}
	// MUTATION: not compared — the old mailbox's window acts on the new one.
	if mailboxID != req.MailboxID {
		oh.AckError("MAILBOX_REPLACED", "this device's mailbox is another one now", false)
		return
	}
	var seq []struct {
		NextSeq int64 `json:"next_seq"`
	}
	if err := oh.DBQueryV2(nextSeqSQL, []interface{}{mailboxID}, &seq); err != nil {
		oh.AckDBError("mailbox-ack: step:read", err)
		return
	}
	if len(seq) != 1 {
		oh.LogError("mailbox-ack: step:read mailbox without its position")
		oh.AckError("SERVER_ERROR", "the mailbox has no position row", false)
		return
	}
	if through >= seq[0].NextSeq {
		oh.AckReason("VALIDATION_FAILED", "ack_ahead", false, nil)
		return
	}
	// MUTATION: deleted without the key — the doors' counters never come down
	//   and a contact's door shuts after DoorStoredMax deposits ever.
	refundKey, reason := oh.MailboxRefundKey()
	if reason != "" {
		oh.AckMailboxRefundKeyRefusal(reason)
		return
	}
	held, release := oh.SeqsJSON(req.Held), oh.SeqsJSON(req.Release)
	var rows []oh.DoorStoredRow
	if err := oh.DBQueryV2(ackRowsSQL, []interface{}{mailboxID, mailboxID, after, through, held, release}, &rows); err != nil {
		oh.AckDBError("mailbox-ack: step:read_refunds", err)
		return
	}
	list, _, malformed := oh.DoorStoredRefundList(refundKey, rows)
	if malformed > 0 {
		// A refund that does not map back: never written by this code under
		// this key. Said by step, never with a value; its counter stays up.
		oh.LogError("mailbox-ack: step:refund a refund did not map back to a door")
	}
	// The counters first, each lowered by its deposits still there; then the
	// delete; then the counters that reached zero. Three statements whatever
	// the number of doors.
	// MUTATION: the refunds after the delete — they count nothing and no door's counter comes down.
	ops := []oh.DBOp{
		oh.DoorStoredRefundOp(list),
		oh.Exec(ackDeleteSQL, mailboxID, after, through, held, release, through, mailboxID),
		oh.Exec(oh.DoorStoredCleanSQL, list),
		// The mailbox back under its low marks in every room is
		// unmarked in the commit that drained it: its next fill tells it again.
		// MUTATION: not cleared — a phone told once is never told again.
		oh.MailboxFillingClearOp(mailboxID),
	}
	const at = 1
	res, err := oh.DBTransaction(ops)
	if err != nil {
		oh.AckDBError("mailbox-ack: step:delete", err)
		return
	}
	oh.AckOk(map[string]interface{}{"deleted": res.At(at).RowsAffected})
}
