// prune-push-log — cron-trigger function, hourly. Drops the push pipelines'
// ledgers past the window anything reads them in.
//
// push_log is the idempotency ledger for the message push pipeline
// (message-push-handler), PRIMARY KEY (message_id, user_id): one row per
// (message, recipient) recording that the recipient was notified exactly once.
// request_push_log is the equivalent ledger for the request push pipeline
// (join-request-push-handler + invitation-push-handler), PRIMARY KEY
// (request_key, user_id): one row per (request-event, recipient). (The call
// ring's ledger, call_push_log, left with the 1:1 call's server row:
// a ring is claimed per deposit in `mailbox_rings`, pruned by prune-ring-stamps.) In both tables the business key is globally
// unique within its window, so rows have no value beyond the redelivery/retry
// window — 7d is generous. Without pruning each table grows unbounded (one row
// per push).
//
// Two more ledgers had no retention at all:
//
//   - push_quiet, one row per (recipient, conversation) that ever made a sound.
//     Its only reader is message-push-handler's claimSound, a conditional
//     upsert that treats a row older than its quiet window (soundQuietWindowMs,
//     60 s) exactly as no row. A row an hour old decides nothing; it goes.
//   - subscription_reminder_log, one row per (subscription, slot) reminded.
//     Its only reader is subscription-expiry-reminders' claim, and only for a
//     subscription it still selects: latest expiry within 7 days ahead and 2
//     days past (julianday(expires_at) - julianday('now') > -2). A claim is
//     therefore read at most ~9 days after it was made. A row goes once it is
//     30 days old AND its subscription can no longer be selected — gone, with
//     no expiry, or more than 3 days past it (a day's margin on the reader's 2).
//     The two conditions are each enough; both are asked so neither alone is
//     load-bearing.
//
// In batches (oramahost/prune.go): a pass per table, each a batch a
// commit, all within the run's one deadline, each pass's line in the
// function's log. The cutoffs are read from the clock once, by the run (the
// host clock is the real one since Orama 0.122.34, rpc.go NowMillis).
package main

import (
	oh "anchat/serverless/oramahost"
)

const (
	ledgerKeepMs   = int64(7 * 24 * 60 * 60 * 1000)
	quietKeepMs    = int64(60 * 60 * 1000)
	reminderKeepMs = int64(30 * 24 * 60 * 60 * 1000)
)

const (
	deletePushLogSQL = `DELETE FROM push_log WHERE rowid IN (
	SELECT rowid FROM push_log WHERE sent_at < ? LIMIT ?)`
	deleteRequestPushLogSQL = `DELETE FROM request_push_log WHERE rowid IN (
	SELECT rowid FROM request_push_log WHERE sent_at < ? LIMIT ?)`
	deletePushQuietSQL = `DELETE FROM push_quiet WHERE rowid IN (
	SELECT rowid FROM push_quiet WHERE last_sound_at < ? LIMIT ?)`
	deleteReminderLogSQL = `DELETE FROM subscription_reminder_log WHERE rowid IN (
	SELECT l.rowid FROM subscription_reminder_log l
	 WHERE l.sent_at < ?
	   AND NOT EXISTS (SELECT 1 FROM subscriptions s
	                    WHERE s.subscription_id = l.subscription_id
	                      AND s.expires_at IS NOT NULL
	                      AND julianday(s.expires_at) - julianday('now') > -3)
	 LIMIT ?)`
)

// The run's passes, in order, their cutoffs from the run's clock.
func pushLogPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "push_log", Batch: []string{deletePushLogSQL}, Args: []interface{}{nowMs - ledgerKeepMs}}
}

func requestPushLogPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "request_push_log", Batch: []string{deleteRequestPushLogSQL}, Args: []interface{}{nowMs - ledgerKeepMs}}
}

func pushQuietPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "push_quiet", Batch: []string{deletePushQuietSQL}, Args: []interface{}{nowMs - quietKeepMs}}
}

func reminderLogPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "subscription_reminder_log", Batch: []string{deleteReminderLogSQL}, Args: []interface{}{nowMs - reminderKeepMs}}
}

func main() {
	run := oh.StartPrune("prune-push-log")
	nowMs := oh.NowMillis()
	// Each pass runs whatever the one before it did: a table that fails does
	// not hold back the others; the run's answer is the failure (AckPrune).
	oh.AckPrune("prune-push-log",
		run.Pass(pushLogPass(nowMs)),
		run.Pass(requestPushLogPass(nowMs)),
		run.Pass(pushQuietPass(nowMs)),
		run.Pass(reminderLogPass(nowMs)),
	)
}
