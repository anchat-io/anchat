// prune-idempotency-log — cron-trigger function. Drops idempotency_log rows
// older than 30 days (matches the outbox max retry window).
//
// In batches (oramahost/prune.go): oldest first, a batch a
// commit, within the run's time, the run's line in the function's log. The
// cutoff is read from the clock once, by the run (the host clock is the real
// one since Orama 0.122.34, rpc.go NowMillis).
//
// And the pair budgets (migration 0202): who rang whom and whose
// prekeys who claimed, kept no longer than the longest window that counts them
// (a day). A row of a pair that never spends again would otherwise stay.
package main

import (
	oh "anchat/serverless/oramahost"
)

const keepMs = int64(30 * 24 * 60 * 60 * 1000)

// deleteBatchSQL removes the oldest records older than the cutoff, `LIMIT ?`
// of them (idx_idempotency_created).
const deleteBatchSQL = `DELETE FROM idempotency_log WHERE rowid IN (
	SELECT rowid FROM idempotency_log WHERE created_at < ? ORDER BY created_at LIMIT ?)`

func pass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "idempotency_log", Batch: []string{deleteBatchSQL}, Args: []interface{}{nowMs - keepMs}}
}

// pairBudgetsPass is the pair budgets older than their longest window.
func pairBudgetsPass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{Name: "pair_budgets", Batch: []string{oh.PairBudgetsPruneSQL},
		Args: []interface{}{nowMs - oh.PairBudgetsKeepMs}}
}

func main() {
	run := oh.StartPrune("prune-idempotency-log")
	now := oh.NowMillis()
	oh.AckPrune("prune-idempotency-log", run.Pass(pass(now)), run.Pass(pairBudgetsPass(now)))
}
