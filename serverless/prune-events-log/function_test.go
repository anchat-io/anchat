//go:build !wasip1

package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// What the prune removes is recorded in the commit that removes it.
// A batch at a time, each its own commit, within the run's time.

const clock = int64(1790000000000)

func commitOps(t *testing.T, i int) []oh.DBOp {
	t.Helper()
	var batch struct {
		Ops []oh.DBOp `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[i]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

func batchOf(deleted int) string {
	b, _ := json.Marshal(map[string]interface{}{"committed": true, "results": []map[string]interface{}{
		{"kind": "exec", "rows_affected": 2}, {"kind": "exec", "rows_affected": deleted}}})
	return string(b)
}

func TestPruneEventsLog_advancesTheWatermarkAndDeletesInOneCommitPerBatch(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = []string{`{"rows":[{"bytes":1000}]}`, `{"rows":[{"bytes":7}]}`}
	oh.Host.TxResults = []string{batchOf(oh.PruneBatchRows), batchOf(7)}

	out := oh.RunMain(t, main, `{}`)

	// MUTATION: one batch only — a backlog bigger than a batch waits a day a batch.
	if len(oh.Host.TxOps) != 2 || !strings.Contains(out, `"rows":507`) || !strings.Contains(out, `"stopped_by":"drained"`) {
		t.Fatalf("two batches, the second short: drained; got %d commits, %s", len(oh.Host.TxOps), out)
	}
	ops := commitOps(t, 0)
	if len(ops) != 2 {
		t.Fatalf("watermark then delete, got %d statements", len(ops))
	}
	// MUTATION: the delete first loses the rows the watermark is read from.
	if !strings.Contains(ops[0].SQL, "UPDATE event_seq") || !strings.Contains(ops[0].SQL, "pruned_through") ||
		!strings.Contains(ops[1].SQL, "DELETE FROM events") {
		t.Fatalf("the watermark moves first, the delete second: %v", ops)
	}
	// MUTATION: a clock read in SQL can run past the watermark's cutoff and
	// remove an event the watermark does not cover; both carry the run's one
	// cutoff, and the batch size bound last.
	for _, op := range ops {
		if strings.Contains(op.SQL, "unixepoch") || strings.Contains(op.SQL, "'now'") {
			t.Fatalf("the cutoff is the run's, bound, never read again: %s", op.SQL)
		}
		if len(op.Args) != 2 || op.Args[0].(float64) != float64(clock-keepMs) || op.Args[1].(float64) != oh.PruneBatchRows {
			t.Fatalf("bound to (cutoff, batch size): %v", op.Args)
		}
	}
	// The size is read before each batch, with the same values.
	if len(oh.Host.Queries) != 2 || oh.Host.Queries[0].Query != batchBytesSQL {
		t.Fatalf("one size read a batch: %v", oh.Host.Queries)
	}
	line := strings.Join(oh.Host.Logs, "\n")
	// MUTATION: no line — a cron's answer goes nowhere a person reads.
	if !strings.Contains(line, "prune-events-log pass=events rows=507 batches=2 stopped_by=drained bytes=1007") {
		t.Fatalf("the pass says what it did; logs %v", oh.Host.Logs)
	}
}

func TestPruneEventsLog_aSizeThatCouldNotBeReadIsAFloorAndThePruneGoesOn(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = []string{`{"error":"database is locked"}`}
	oh.Host.TxResults = []string{batchOf(3)}

	out := oh.RunMain(t, main, `{}`)

	// MUTATION: the failed measure stops the prune, or prints a floor as a total.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"rows":3`) || !strings.Contains(out, `"bytes_complete":false`) {
		t.Fatalf("pruned, the size marked incomplete; got %s", out)
	}
	if !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "bytes>=0 incomplete") {
		t.Fatalf("a floor is printed as one; logs %v", oh.Host.Logs)
	}
}

func TestPruneEventsLog_reportsAFailedPrune(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = []string{`{"rows":[{"bytes":0}]}`}
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":0,"results":[{"kind":"exec","error":"no such column: pruned_through"}]}`}
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: acking a prune that rolled back reports 0 deleted as a clean run.
	if strings.Contains(out, `"ok":true`) {
		t.Fatalf("a rolled-back prune is reported, never acked ok: %s", out)
	}
	if !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "pass=events rows=0 batches=0 stopped_by=error") {
		t.Fatalf("the failure has its line; logs %v", oh.Host.Logs)
	}
}

// The statements, for tests/specs/prune-events-log-sql to EXECUTE in batches
// against a real SQLite (tests/vectors/prune-events-log-ops.json): text cannot
// show what a DELETE removes. Each binds (cutoff, batch size).
// WRITE_PRUNE_EVENTS_VECTORS=1 go test -count=1 -run TestPruneEventsLog_vector .
func TestPruneEventsLog_vector(t *testing.T) {
	p := pass(clock)
	out, err := json.MarshalIndent([]map[string]string{
		{"name": "advance", "sql": p.Batch[0]},
		{"name": "delete", "sql": p.Batch[1]},
		{"name": "bytes", "sql": p.Bytes},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "prune-events-log-ops.json")
	if os.Getenv("WRITE_PRUNE_EVENTS_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the prune statements changed: run tests/specs/prune-events-log-sql against the new ones — " +
			"WRITE_PRUNE_EVENTS_VECTORS=1 go test -count=1 -run TestPruneEventsLog_vector .")
	}
}
