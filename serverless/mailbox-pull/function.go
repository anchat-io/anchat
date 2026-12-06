// mailbox-pull — handler for the `mailbox.pull` op.
//
// The calling device reads the deposits waiting in its own mailbox after the
// position it has (`after_seq`), oldest first: at most 64, and at most 1 MiB
// of deposit text (one deposit always, whatever its size, so a page always
// moves). A deposit stays until the device acknowledges it (`mailbox.ack`) or
// the retention prunes it (`mailbox-prune`, 30 days).
//
// A LOSS IS A FACT WITH A NAME. The page states `pruned_below`: every position
// below it that was never acknowledged was pruned. A device whose `after_seq`
// lies below it (`pruned_below > after_seq + 1`) lost deposits, and is told so
// — never handed an empty page that reads as "nothing came".
//
// The page names no sender and no door: the server has neither. Each deposit
// carries the KIND of the door it came through (`door_kind`: contact, intro,
// qr), which the device opens it by.
//
// HELD DEPOSITS, READ AGAIN (selective acknowledgement): the other
// form of the request, `{seqs}`, reads the deposits the device kept here when
// it acknowledged their window (`mailbox.ack` `held`), by position, when the
// fact it waited for arrived. The same page, plus `missing`: the asked seqs the
// mailbox does not hold (below `pruned_below`: pruned). Exactly one form per
// request.
//
// The statements, the bounds and the shaping are oramahost/mailboxpage.go's:
// mailbox-peek answers the same page, and the two cannot drift.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	AfterSeq *int64  `json:"after_seq"`
	Limit    *int    `json:"limit"`
	Seqs     []int64 `json:"seqs"`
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
	if req.Seqs != nil {
		// MUTATION: both forms taken — a read by seqs with an `after_seq` beside it
		// answers one and ignores the other.
		if req.AfterSeq != nil || req.Limit != nil || len(req.Seqs) == 0 ||
			!oh.SeqList(req.Seqs, 1, 1<<53, oh.MailboxHeldReadMax) {
			oh.AckReason("VALIDATION_FAILED", "seqs", false, nil)
			return
		}
		readHeld(caller, req.Seqs)
		return
	}
	if req.AfterSeq == nil || *req.AfterSeq < 0 {
		oh.AckReason("VALIDATION_FAILED", "after_seq", false, nil)
		return
	}
	limit := oh.MailboxPageMaxDeposits
	if req.Limit != nil {
		if *req.Limit < 1 || *req.Limit > oh.MailboxPageMaxDeposits {
			oh.AckReason("VALIDATION_FAILED", "limit", false, nil)
			return
		}
		limit = *req.Limit
	}
	mailboxID, ok := oh.RequireOwnMailbox(caller)
	if !ok {
		return
	}
	var seqRows []oh.MailboxSeqRow
	var rows []oh.MailboxDepositRow
	if err := oh.DBQueryBatchInto(oh.MailboxPageQueries(mailboxID, *req.AfterSeq, limit),
		[]interface{}{&seqRows, &rows}); err != nil {
		oh.AckDBError("mailbox-pull: step:read", err)
		return
	}
	page, ok := oh.MailboxPageAnswer("mailbox-pull", mailboxID, seqRows, rows, limit)
	if !ok {
		return
	}
	oh.AckOk(page)
}

// readHeld answers a read by seqs of the caller's own mailbox.
func readHeld(caller string, seqs []int64) {
	mailboxID, ok := oh.RequireOwnMailbox(caller)
	if !ok {
		return
	}
	var seqRows []oh.MailboxSeqRow
	var rows []oh.MailboxDepositRow
	if err := oh.DBQueryBatchInto(oh.MailboxHeldQueries(mailboxID, seqs),
		[]interface{}{&seqRows, &rows}); err != nil {
		oh.AckDBError("mailbox-pull: step:read-held", err)
		return
	}
	page, ok := oh.MailboxHeldAnswer("mailbox-pull", mailboxID, seqs, seqRows, rows)
	if !ok {
		return
	}
	oh.AckOk(page)
}
