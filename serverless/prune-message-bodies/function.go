// prune-message-bodies — cron-trigger function. Drops encrypted_content for
// messages older than 30 days. Metadata stub stays.
//
// Idempotent: empty content stays empty.
//
// In batches (oramahost/prune.go): the oldest bodies
// first, a batch a commit, within the run's time; the run's line in the
// function's log says how many and how many bytes it blanked.
//
// THERE IS NO EARLY DROP. It blanked a
// body once no undelivered `device_inbox` row named it — but the app never
// acknowledged a row and `prune-device-inbox` drops every row at 7 days, so
// "no row" meant "7 days old" as often as "delivered": every body went at about
// 7 days, and a device away longer found each older message unopenable.
//
// It does not come back on the owed record either:
// a body blanked once every device holds it is a signal anyone who reads the
// history sees — a stranger with a message request watching their message
// empty learns every device of the recipient has synced, incognito or not. And
// it buys little: devices delete each message key once opened, the payloads
// are post-quantum hybrid, and the cap already bounds what the server keeps.
// The owed record stays — it is what makes catching up complete.
//
// THE RECEIPTS GO WITH THE BODIES: a second pass
// deletes the server's `message_receipts` rows past the
// same 30 days (receiptsPass). See receiptsSQL for why nothing misses them.
package main

import (
	"time"

	oh "anchat/serverless/oramahost"
)

// ARCHIVE CONVERSATIONS ARE EXEMPT.
//
// This function exists because the server is a relay, not an archive: every
// device keeps its own copy, so once a message is old enough the server's
// ciphertext is redundant — and holding E2EE ciphertext forever is a liability
// as well as a cost.
//
// A public group inverts that. Its promise is that a member who joins next year
// can read what was said today, and the server's copy is the ONLY thing that
// can serve them: no device of theirs was there to keep one. Blanking it does
// not reclaim a redundant copy, it deletes the history the product promises is
// permanent — silently, and with no way to tell afterwards that anything was
// ever there.
//
// `crypto_model` is fixed at creation (migration 0050), so the test cannot
// become stale.
const notArchived = ` AND NOT EXISTS (
	SELECT 1 FROM conversations c
	 WHERE c.conversation_id = messages.conversation_id
	   AND c.crypto_model = 'archive')`

// candidatesSQL: the oldest bodies past 30 days, `LIMIT ?` of them
// (idx_messages_ts_for_prune, partial on a body still there). Args: the cutoff,
// the batch size.
const candidatesSQL = `SELECT rowid FROM messages
		 WHERE encrypted_content != ''
		   AND server_timestamp IS NOT NULL
		   AND server_timestamp < ?` + notArchived + `
		 ORDER BY server_timestamp
		 LIMIT ?`

// hardCap blanks every body older than 30 days, regardless of delivery state,
// a batch at a time. Its triggers on the bodies owed to
// devices went with those tables (migration 0212), and with the private
// conversations whose bodies they served.
const hardCap = `UPDATE messages
		 SET encrypted_content = ''
		 WHERE rowid IN (` + candidatesSQL + `)`

// hardCapBytesSQL is the size of the bodies the next batch blanks, read just
// before it with the same values.
const hardCapBytesSQL = `SELECT COALESCE(SUM(LENGTH(CAST(encrypted_content AS BLOB))), 0) AS bytes
		 FROM messages WHERE rowid IN (` + candidatesSQL + `)`

// keepMs is a body's life on the server: 30 days.
const keepMs = int64(30 * 24 * 60 * 60 * 1000)

// pass is the hard cap, its cutoff `nowMs` less 30 days. The cutoff is read
// from the clock once, by the run (the host clock is the real one since Orama
// 0.122.34, rpc.go NowMillis).
func pass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{
		Name:  "hard_cap",
		Batch: []string{hardCap},
		Bytes: hardCapBytesSQL,
		Args:  []interface{}{nowMs - keepMs},
	}
}

// RECEIPTS PAST A BODY'S LIFE ARE DELETED, as long as
// the app keeps working.
//
// The only writer is message-create: the sender's SENT receipt, one per
// message, its `timestamp` the message's `sent_at` in the one spelling
// SentAtProblem admits (oh.SentAtLayout), so text order is time order. Its
// readers are sync-backfill and messages-history, which ship the receipts of
// the messages of a page; a device stores them (MessageReceiptRepository.
// upsertFromSync) and nothing on it reads them back: the ticks and "seen" are
// the participants' read cursors, the unread counts the cursors against
// `created_seq`, and a synced message is SENT by its own row. A page whose old
// messages come without their receipts therefore draws, counts and sends
// exactly as before (tests/specs/receipt-less-history-page). A device's own
// rows are never touched: the prune emits nothing.
//
// Every conversation, a public group's included: the archive exemption above
// keeps a BODY a later member needs; a receipt serves nobody.
// (idx_receipts_timestamp, migration 0193.) Args: the cutoff, the batch size.
const receiptsSQL = `DELETE FROM message_receipts WHERE rowid IN (
	SELECT rowid FROM message_receipts
	 WHERE timestamp < ?
	 ORDER BY timestamp
	 LIMIT ?)`

// receiptsPass deletes the receipts older than a body's life (keepMs, the
// hard cap's own), cut off at `nowMs` less it, in the receipts' spelling.
func receiptsPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{
		Name:  "receipts",
		Batch: []string{receiptsSQL},
		Args:  []interface{}{receiptsCutoff(nowMs)},
	}
}

// receiptsCutoff is `nowMs` less keepMs as a receipt's timestamp spells it.
func receiptsCutoff(nowMs int64) string {
	return time.UnixMilli(nowMs - keepMs).UTC().Format(oh.SentAtLayout)
}

func main() {
	run := oh.StartPrune("prune-message-bodies")
	nowMs := oh.NowMillis()
	bodies := run.Pass(pass(nowMs))
	receipts := run.Pass(receiptsPass(nowMs))
	oh.AckPrune("prune-message-bodies", bodies, receipts)
}
