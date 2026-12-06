// mailbox-prune — cron-trigger function (serverless/triggers.json, hourly):
// the delivery plane's retention.
//
// It runs whether or not anyone pulls: a mailbox nobody pulls (a phone lost, a
// device never reopened) must not keep its deposits for ever. Each pass a
// batch at a time (oh.PruneRun), every batch one commit:
//
//   - deposits: older than 30 days. The mailbox's `pruned_below` moves past
//     the highest position the batch removes, in the same commit, and every
//     deposit below it goes with it — so "pruned below P" means exactly what
//     the pull says it does (a deposit below P that was never acknowledged was
//     pruned). A deposit acknowledged is deleted by the ack and moves nothing.
//     Each deposit pruned is refunded to its door's counter in the mailbox
//     (`mailbox_door_stored`, oramahost/mailboxrefund.go; its count and its
//     classes, by the row's `size_class`): the batch is READ
//     first — every deposit at or below the batch's highest position in each
//     of its mailboxes, which is exactly what the commit's line removes — its
//     refunds mapped back under MAILBOX_REFUND_KEY, and the commit, driven by
//     what was read, lowers each counter by the deposits still there, moves
//     the line and deletes. Without the key the deposits pass does not run
//     (said by name, an error of the run); the other passes do.
//   - doors: a day past their expiry (a door closed earlier stays until then:
//     the gateway checks the capability's expiry itself; our row only has to
//     outlive it).
//   - intro spends: of epochs older than the previous month (a token is
//     redeemable this month and the last, so its spend is kept as long).
//   - lookup spends: the same rule, the same reason.
//   - issuance counts: older than two UTC days.
//   - the doors' deposit budget stamps (`dep:<door>` in user_lookups): older
//     than the day window. A door that stops being used is never spent on
//     again, and nothing else would remove them.
//
// The cutoffs are read from the clock once, by the run, and bound into every
// statement. It logs counters only (oh.PruneRun's lines): no id.
package main

import (
	"encoding/json"
	"fmt"

	oh "anchat/serverless/oramahost"
)

const (
	depositKeepMin   = 30 * 24 * 60
	doorGraceMin     = 24 * 60
	issuedKeepDays   = 2
	depositStampKeep = int64(24 * 60 * 60 * 1000)
)

// depositBatchSQL reads the batch: the oldest deposits older than the cutoff
// (`?`, a minute), `LIMIT ?` of them, and with them every deposit at or below
// the batch's highest position in each of its mailboxes — what the commit's
// line then removes — each with its refund. Args: the cutoff, the batch size.
const depositBatchSQL = `WITH batch AS (
	  SELECT mailbox_id, seq FROM deposits
	   WHERE deposited_min < ?
	   ORDER BY deposited_min, mailbox_id, seq
	   LIMIT ?)
	SELECT d.mailbox_id, d.seq, d.deposit_id, d.refund FROM deposits d
	 WHERE d.mailbox_id IN (SELECT mailbox_id FROM batch)
	   AND d.seq <= (SELECT MAX(b.seq) FROM batch b WHERE b.mailbox_id = d.mailbox_id)
	 ORDER BY d.mailbox_id, d.seq`

const (
	// advancePrunedBelowSQL moves each read mailbox's line past the highest
	// position read for it; the line only moves up (MAX with itself). Args:
	// the read positions ([{m, s}], one JSON array), twice.
	advancePrunedBelowSQL = `UPDATE mailbox_seq
	   SET pruned_below = MAX(pruned_below,
	         (SELECT MAX(json_extract(j.value, '$.s')) + 1 FROM json_each(?) j
	           WHERE json_extract(j.value, '$.m') = mailbox_seq.mailbox_id))
	 WHERE mailbox_id IN (SELECT json_extract(value, '$.m') FROM json_each(?))`

	// deleteBelowLineSQL deletes every deposit below its mailbox's line, in
	// the read mailboxes. Args: the read positions.
	deleteBelowLineSQL = `DELETE FROM deposits
	 WHERE mailbox_id IN (SELECT json_extract(value, '$.m') FROM json_each(?))
	   AND seq < (SELECT s.pruned_below FROM mailbox_seq s WHERE s.mailbox_id = deposits.mailbox_id)`

	deleteDoorsSQL = `DELETE FROM mailbox_doors WHERE rowid IN
	   (SELECT rowid FROM mailbox_doors WHERE expires_min < ? LIMIT ?)`

	deleteSpentSQL = `DELETE FROM intro_spent WHERE rowid IN
	   (SELECT rowid FROM intro_spent WHERE key_epoch < ? LIMIT ?)`

	deleteLookupSpentSQL = `DELETE FROM lookup_spent WHERE rowid IN
	   (SELECT rowid FROM lookup_spent WHERE key_epoch < ? LIMIT ?)`

	deleteIssuedSQL = `DELETE FROM intro_issued WHERE rowid IN
	   (SELECT rowid FROM intro_issued WHERE day < ? LIMIT ?)`

	// The prefix range of `dep:` keys (`;` follows `:`), so the read uses the
	// lookups' index rather than a LIKE.
	deleteDepositStampsSQL = `DELETE FROM user_lookups WHERE rowid IN
	   (SELECT rowid FROM user_lookups
	     WHERE caller_user_id >= 'dep:' AND caller_user_id < 'dep;' AND looked_up_at <= ? LIMIT ?)`
)

// Each pass at `nowMs`, a function of its own so every statement it runs is
// known from the code (pnpm db:lint:server).

// position is one read deposit's place, for the commit's line and delete.
type position struct {
	M string `json:"m"`
	S int64  `json:"s"`
}

// depositsPass prunes the deposits a batch at a time, each batch read first
// and its commit driven by what was read: the refunds (before the delete, by
// the deposits still there), the line, the delete, the counters at zero.
func depositsPass(run *oh.PruneRun, nowMs int64) oh.PruneResult {
	res := oh.PruneResult{Name: "deposits", BytesComplete: true}
	defer func() { run.LogPass(res) }()
	key, reason := oh.MailboxRefundKey()
	if reason != "" {
		// MUTATION: pruned without the key — every pruned deposit's door keeps its count for ever.
		res.Stop, res.Err = oh.PruneError, fmt.Errorf("no refund key: %s", reason)
		return res
	}
	cutoff := nowMs/60000 - depositKeepMin
	for {
		if stop := run.TakeBatch(); stop != "" {
			res.Stop = stop
			return res
		}
		var rows []oh.DoorStoredRow
		if err := oh.DBQueryV2(depositBatchSQL, []interface{}{cutoff, oh.PruneBatchRows}, &rows); err != nil {
			res.Stop, res.Err = oh.PruneError, err
			return res
		}
		if len(rows) == 0 {
			res.Stop = oh.PruneDrained
			return res
		}
		read := make([]position, len(rows))
		for i, r := range rows {
			read[i] = position{M: r.MailboxID, S: r.Seq}
		}
		at, err := json.Marshal(read)
		if err != nil {
			res.Stop, res.Err = oh.PruneError, err
			return res
		}
		list, _, malformed := oh.DoorStoredRefundList(key, rows)
		if malformed > 0 {
			oh.LogError("mailbox-prune: step:refund a refund did not map back to a door")
		}
		// MUTATION: the refunds after the delete — they count nothing, and a
		//   pruned contact's door stays shut.
		ops := []oh.DBOp{
			oh.DoorStoredRefundOp(list),
			oh.Exec(advancePrunedBelowSQL, string(at), string(at)),
			oh.Exec(deleteBelowLineSQL, string(at)),
			oh.Exec(oh.DoorStoredCleanSQL, list),
			// A marked mailbox every room of which is back under its
			// low mark is unmarked, in the commit that took it there: the next
			// fill tells its device again.
			// MUTATION: not cleared — a mailbox that filled once never tells again.
			oh.MailboxFillingClearOp(""),
		}
		out, err := oh.DBTransaction(ops)
		if err != nil {
			res.Stop, res.Err = oh.PruneError, err
			return res
		}
		if len(out.Results) != len(ops) {
			res.Stop, res.Err = oh.PruneError, fmt.Errorf("the commit answered %d of %d statements", len(out.Results), len(ops))
			return res
		}
		res.Rows += out.At(2).RowsAffected
		res.Batches++
		if len(rows) < oh.PruneBatchRows {
			res.Stop = oh.PruneDrained
			return res
		}
	}
}

func doorsPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "doors", Batch: []string{deleteDoorsSQL}, Counted: 0,
		Args: []interface{}{nowMs/60000 - doorGraceMin}}
}

func spentPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "intro_spent", Batch: []string{deleteSpentSQL}, Counted: 0,
		Args: []interface{}{oh.PreviousIntroKeyEpoch(oh.IntroKeyEpoch(nowMs))}}
}

func lookupSpentPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "lookup_spent", Batch: []string{deleteLookupSpentSQL}, Counted: 0,
		Args: []interface{}{oh.PreviousIntroKeyEpoch(oh.IntroKeyEpoch(nowMs))}}
}

func issuedPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "intro_issued", Batch: []string{deleteIssuedSQL}, Counted: 0,
		Args: []interface{}{oh.UTCDay(nowMs/60000) - issuedKeepDays + 1}}
}

func stampsPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "deposit_stamps", Batch: []string{deleteDepositStampsSQL}, Counted: 0,
		Args: []interface{}{nowMs - depositStampKeep}}
}

func main() {
	run := oh.StartPrune("mailbox-prune")
	// One clock read for the run: every cutoff from the same moment.
	now := oh.NowMillis()
	oh.AckPrune("mailbox-prune",
		depositsPass(run, now),
		run.Pass(doorsPass(now)),
		run.Pass(spentPass(now)),
		run.Pass(lookupSpentPass(now)),
		run.Pass(issuedPass(now)),
		run.Pass(stampsPass(now)))
}
