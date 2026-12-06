//go:build !wasip1

// A retention prune is bounded by its run, not by its backlog: batches of a fixed size, one end for the whole run, a cap on
// batches, and a line per pass saying which limit stopped it.
//
// RULE FOR THIS FILE: every case traces to that contract.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	testClock    = int64(1790000000000)
	testPruneSQL = `DELETE FROM push_log WHERE rowid IN (SELECT rowid FROM push_log WHERE sent_at < ? LIMIT ?)`
	testSizeSQL  = `SELECT COALESCE(SUM(LENGTH(message_id)), 0) AS bytes FROM push_log WHERE rowid IN (SELECT rowid FROM push_log WHERE sent_at < ? LIMIT ?)`
)

func testPass() PrunePass {
	return PrunePass{Name: "t", Batch: []string{testPruneSQL}, Args: []interface{}{int64(42)}}
}

func affected(n int) string {
	b, _ := json.Marshal(map[string]interface{}{"committed": true, "results": []map[string]interface{}{
		{"kind": "exec", "rows_affected": n}}})
	return string(b)
}

func logs() string { return strings.Join(Host.Logs, "\n") }

func TestPrune_drainsOnAShortBatchAndBindsTheBatchSizeLast(t *testing.T) {
	ResetHost()
	Host.ClockMs = testClock
	Host.TxResults = []string{affected(PruneBatchRows), affected(PruneBatchRows), affected(3)}

	res := StartPrune("fn").Pass(testPass())

	if res.Stop != PruneDrained || res.Rows != 2*PruneBatchRows+3 || res.Batches != 3 || res.Err != nil {
		t.Fatalf("three batches, drained by the short one; got %+v", res)
	}
	var batch struct {
		Ops []DBOp `json:"ops"`
	}
	if err := json.Unmarshal([]byte(Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the size spliced into the text, or bound anywhere but last.
	if len(batch.Ops) != 1 || batch.Ops[0].SQL != testPruneSQL || len(batch.Ops[0].Args) != 2 ||
		batch.Ops[0].Args[0].(float64) != 42 || batch.Ops[0].Args[1].(float64) != PruneBatchRows {
		t.Fatalf("the pass's values, then the batch size; got %+v", batch.Ops)
	}
	// MUTATION: no line, or a line that says nothing of why it stopped.
	if !strings.Contains(logs(), "fn pass=t rows=1003 batches=3 stopped_by=drained") || strings.Contains(logs(), "bytes") {
		t.Fatalf("the pass's line, no bytes for a pass that does not measure; logs %v", Host.Logs)
	}
}

func TestPrune_aFailedBatchStopsThePassAsAnError(t *testing.T) {
	ResetHost()
	Host.ClockMs = testClock
	Host.TxResults = []string{affected(PruneBatchRows), `{"committed":false,"failed_index":0,"results":[{"kind":"exec","error":"database is locked"}]}`}

	res := StartPrune("fn").Pass(testPass())

	// MUTATION: a failure read as drained — a table that cannot be pruned
	// looks like one with nothing to prune.
	if res.Stop != PruneError || res.Err == nil || res.Rows != PruneBatchRows {
		t.Fatalf("an error, with what was done before it; got %+v", res)
	}
	if !strings.Contains(logs(), "fn pass=t rows=500 batches=1 stopped_by=error error=") {
		t.Fatalf("said, with the error; logs %v", Host.Logs)
	}
}

func TestPrune_aCommitAnsweringTooFewStatementsIsAnError(t *testing.T) {
	ResetHost()
	Host.ClockMs = testClock
	Host.TxResults = []string{`{"committed":true,"results":[]}`}

	res := StartPrune("fn").Pass(testPass())

	// MUTATION: a short answer read as 0 rows — drained.
	if res.Stop != PruneError {
		t.Fatalf("an answer missing its statement is an error; got %+v", res)
	}
}

func TestPrune_oneEndForTheWholeRunSharedByEveryPass(t *testing.T) {
	ResetHost()
	Host.ClockMs = testClock
	// 30 s a batch: starts at 0 and 30 s fit (+15 ≤ 55); the next, at 60 s,
	// does not.
	Host.TxTakesMs = 30_000
	Host.TxResults = []string{affected(PruneBatchRows), affected(PruneBatchRows), affected(PruneBatchRows)}

	run := StartPrune("fn")
	first := run.Pass(testPass())
	second := run.Pass(testPass())

	if first.Stop != PruneBudget || first.Batches != 2 {
		t.Fatalf("the first pass stops at the run's end; got %+v", first)
	}
	// MUTATION: an end per pass — the second starts a fresh budget and the
	// run outlives its timeout.
	if second.Stop != PruneBudget || second.Batches != 0 || len(Host.TxOps) != 2 {
		t.Fatalf("the second pass has the same end, already passed; got %+v, %d commits", second, len(Host.TxOps))
	}
}

func TestPrune_theCapOnBatchesHoldsWhenTheClockDoesNotMove(t *testing.T) {
	ResetHost()
	Host.ClockMs = testClock // never advances: a frozen clock
	for i := 0; i < PruneMaxBatches+5; i++ {
		Host.TxResults = append(Host.TxResults, affected(PruneBatchRows))
	}

	run := StartPrune("fn")
	first := run.Pass(testPass())
	second := run.Pass(testPass())

	// MUTATION: no cap — a clock that does not move never ends the run.
	if first.Stop != PruneMaxBatchesStop || first.Batches != PruneMaxBatches || len(Host.TxOps) != PruneMaxBatches {
		t.Fatalf("stopped at the cap; got %+v, %d commits", first, len(Host.TxOps))
	}
	// The cap is the run's, like its end.
	if second.Stop != PruneMaxBatchesStop || second.Batches != 0 {
		t.Fatalf("the cap is shared by the run's passes; got %+v", second)
	}
	if !strings.Contains(logs(), "stopped_by=max_batches") {
		t.Fatalf("said; logs %v", Host.Logs)
	}
}

func TestPrune_bytesAreMeasuredBeforeEachBatchAndAFloorIsNeverATotal(t *testing.T) {
	ResetHost()
	Host.ClockMs = testClock
	p := testPass()
	p.Bytes = testSizeSQL
	Host.QueryResults = []string{`{"rows":[{"bytes":100}]}`, `{"rows":[{"bytes":7}]}`}
	Host.TxResults = []string{affected(PruneBatchRows), affected(1)}

	res := StartPrune("fn").Pass(p)

	if !res.BytesComplete || res.Bytes != 107 || len(Host.Queries) != 2 || Host.Queries[0].Query != testSizeSQL {
		t.Fatalf("one size read a batch, summed; got %+v %v", res, Host.Queries)
	}
	if !strings.Contains(logs(), "stopped_by=drained bytes=107") {
		t.Fatalf("the total; logs %v", Host.Logs)
	}

	ResetHost()
	Host.ClockMs = testClock
	Host.QueryResults = []string{`{"rows":[{"bytes":100}]}`, `{"error":"database is locked"}`}
	Host.TxResults = []string{affected(PruneBatchRows), affected(1)}

	res = StartPrune("fn").Pass(p)

	// MUTATION: a failed measure stops the prune — the report decides the job.
	if res.Stop != PruneDrained || res.Rows != PruneBatchRows+1 {
		t.Fatalf("the prune went on; got %+v", res)
	}
	// MUTATION: the floor printed as a total.
	if res.BytesComplete || res.Bytes != 100 || !strings.Contains(logs(), "bytes>=100 incomplete") || strings.Contains(logs(), " bytes=100") {
		t.Fatalf("a floor, said as one; got %+v logs %v", res, Host.Logs)
	}
	if a := res.Answer(); a["bytes_complete"] != false || a["bytes"] != int64(100) {
		t.Fatalf("the answer says it too; got %v", a)
	}
}

func TestPrune_aStorageCallStartsOnlyIfItEndsBeforeTheRunDoes(t *testing.T) {
	ResetHost()
	Host.ClockMs = testClock
	run := StartPrune("fn")
	if !run.StorageCallFits() {
		t.Fatal("at the start a call fits")
	}
	// 55 s end − 28 s worst case: a call may start up to 27 s in.
	Host.ClockMs = testClock + 27_000
	if !run.StorageCallFits() {
		t.Fatal("at 27 s it still ends by 55 s")
	}
	Host.ClockMs++
	// MUTATION: the check against the start, or against the timeout itself.
	if run.StorageCallFits() {
		t.Fatal("past 27 s it would end after the run")
	}
}

func TestPrune_aRunWithAFailedPassIsAnsweredWithTheFailure(t *testing.T) {
	ResetHost()
	Host.ClockMs = testClock
	Host.TxResults = []string{`{"committed":false,"failed_index":0,"results":[{"kind":"exec","error":"database is locked"}]}`, affected(2)}
	run := StartPrune("fn")
	a, b := run.Pass(testPass()), run.Pass(testPass())

	out := RunMain(t, func() { AckPrune("fn", a, b) }, "")

	// MUTATION: acked ok with the counts of the passes that ran.
	if strings.Contains(out, `"ok":true`) || !strings.Contains(out, "STORAGE_ERROR") {
		t.Fatalf("the failure is the answer; got %s", out)
	}
}

// The run's end is computed from the timeout its function runs under: every
// function that runs a PruneRun is held to it.
func TestPrune_everyPruneRunsUnderTheTimeoutItsEndIsComputedFrom(t *testing.T) {
	for _, fn := range []string{"prune-events-log", "prune-idempotency-log", "prune-push-log",
		"prune-message-bodies", "prune-device-mail", "prune-attachments", "mailbox-prune", "prune-ring-stamps",
		"prune-abuse-reports"} {
		raw, err := os.ReadFile(filepath.Join("..", fn, "function.yaml"))
		if err != nil {
			t.Fatal(err)
		}
		// MUTATION: a timeout raised or cut without the end that follows it.
		if !strings.Contains(string(raw), "\ntimeout: 60\n") || PruneTimeoutSeconds != 60 {
			t.Fatalf("%s runs under a 60 s timeout: %s", fn, raw)
		}
	}
}
