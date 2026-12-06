// prune-device-mail — cron. Mail nobody took in 30 days goes (migration 0113): the age of the oldest message an envelope there
// could still matter to. `device-mail-fetch` already serves nothing
// older; this keeps the table from growing behind it.
//
// In batches (oramahost/prune.go): oldest first
// (idx on created_at), a batch a commit, within the run's time, the run's line
// in the function's log. The cutoff is read from the clock once, by the run
// (the host clock is the real one since Orama 0.122.34, rpc.go NowMillis).
package main

import oh "anchat/serverless/oramahost"

const keepMs = int64(30 * 86400000)

// pruneSQL removes the oldest mail past the keep, `LIMIT ?` of it.
const pruneSQL = `DELETE FROM device_mail WHERE rowid IN (
	SELECT rowid FROM device_mail WHERE created_at < ? ORDER BY created_at LIMIT ?)`

func pass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "device_mail", Batch: []string{pruneSQL}, Args: []interface{}{nowMs - keepMs}}
}

func main() {
	run := oh.StartPrune("prune-device-mail")
	oh.AckPrune("prune-device-mail", run.Pass(pass(oh.NowMillis())))
}
