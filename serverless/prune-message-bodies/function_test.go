//go:build !wasip1

// A body lives 30 days for every device until the owed record exists. The early drop read "no undelivered
// inbox row" as "delivered", and inbox rows are dropped at 7 days.
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

func TestHardCap_isTheOnlyDrop(t *testing.T) {
	// MUTATION: a shorter window — bodies gone before a device away a while
	// comes back.
	if keepMs != 30*24*60*60*1000 {
		t.Fatalf("the cap is 30 days; it is %d ms", keepMs)
	}
	for _, must := range []string{
		// MUTATION: public groups blanked — the history the product promises.
		"c.crypto_model = 'archive'",
		"NOT EXISTS",
		// MUTATION: the bound dropped — the whole backlog in one statement
		// that a 60 s run cannot finish.
		"LIMIT ?",
	} {
		if !strings.Contains(hardCap, must) || !strings.Contains(hardCapBytesSQL, must) {
			t.Fatalf("the cap and its size read must hold %q; they are %s / %s", must, hardCap, hardCapBytesSQL)
		}
	}
	// MUTATION: the inferred "delivered" back.
	if strings.Contains(hardCap, "device_inbox") {
		t.Fatalf("no body may be dropped on the wake queue: %s", hardCap)
	}
}

func TestHardCap_runsInBatchesAndSaysWhatItBlanked(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = 1790000000000
	oh.Host.QueryResults = []string{`{"rows":[{"bytes":4096}]}`}
	oh.Host.TxResults = []string{
		`{"committed":true,"results":[{"kind":"exec","rows_affected":12}]}`,
		`{"committed":true,"results":[{"kind":"exec","rows_affected":3}]}`,
	}

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"rows":12`) || !strings.Contains(out, `"bytes":4096`) || !strings.Contains(out, `"stopped_by":"drained"`) {
		t.Fatalf("one short batch: drained, its bytes; got %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE messages")
	if len(ops) != 1 || len(ops[0].Args) != 2 || ops[0].Args[0].(float64) != float64(1790000000000-keepMs) {
		t.Fatalf("bound to the run's cutoff and the batch size: %v", ops)
	}
	if !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "prune-message-bodies pass=hard_cap rows=12 batches=1 stopped_by=drained bytes=4096") {
		t.Fatalf("the line; logs %v", oh.Host.Logs)
	}
}

// The receipts go at the bodies' horizon: the same keepMs, read once by the
// run, in the spelling message-create writes a receipt's timestamp in.
func TestReceipts_aPassOfTheirOwnAtTheBodiesHorizon(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = 1790000000000
	oh.Host.QueryResults = []string{`{"rows":[{"bytes":0}]}`}
	oh.Host.TxResults = []string{
		`{"committed":true,"results":[{"kind":"exec","rows_affected":0}]}`,
		`{"committed":true,"results":[{"kind":"exec","rows_affected":7}]}`,
	}

	out := oh.RunMain(t, main, `{}`)

	ops := oh.CommitWith(t, "DELETE FROM message_receipts")
	// MUTATION: another horizon than the cap's, or the cutoff in another
	// spelling (text order is time order only in SentAtLayout).
	want := time.UnixMilli(1790000000000 - keepMs).UTC().Format(oh.SentAtLayout)
	if len(ops) != 1 || len(ops[0].Args) != 2 || ops[0].Args[0] != want || ops[0].Args[1].(float64) != oh.PruneBatchRows {
		t.Fatalf("bound to %q and the batch size; got %v", want, ops)
	}
	if want != "2026-08-22T14:13:20.000Z" {
		t.Fatalf("30 days before the clock, UTC with milliseconds; got %q", want)
	}
	// MUTATION: the pass left out of the answer or the log.
	if !strings.Contains(out, `"receipts":{`) || !strings.Contains(out, `"rows":7`) ||
		!strings.Contains(strings.Join(oh.Host.Logs, "\n"), "prune-message-bodies pass=receipts rows=7 batches=1 stopped_by=drained") {
		t.Fatalf("the receipts pass answered and logged; got %s logs %v", out, oh.Host.Logs)
	}
	for _, must := range []string{"timestamp < ?", "ORDER BY timestamp", "LIMIT ?"} {
		// MUTATION: unbounded, or not the oldest first.
		if !strings.Contains(receiptsSQL, must) {
			t.Fatalf("receiptsSQL must hold %q: %s", must, receiptsSQL)
		}
	}
}

// A failed bodies pass does not keep the receipts pass from its turn, and the
// run is answered with the failure.
func TestReceipts_runEvenWhenTheBodiesPassFailed(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = 1790000000000
	oh.Host.QueryResults = []string{`{"rows":[{"bytes":0}]}`}
	oh.Host.TxResults = []string{
		`{"committed":false,"failed_index":0,"results":[{"kind":"exec","error":"database is locked"}]}`,
		`{"committed":true,"results":[{"kind":"exec","rows_affected":1}]}`,
	}
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: the first failure ends the run; or the run is acked ok.
	if len(oh.Host.TxOps) != 2 || strings.Contains(out, `"ok":true`) {
		t.Fatalf("both passes ran, the run is an error; got %d commits, %s", len(oh.Host.TxOps), out)
	}
}

// The statements, for tests/specs/prune-message-bodies-sql to EXECUTE against a
// real SQLite (tests/vectors/prune-message-bodies-ops.json). Each binds
// (cutoff, batch size): the hard cap's in ms, the receipts' as SentAtLayout.
// WRITE_PRUNE_BODIES_VECTORS=1 go test -count=1 -run TestHardCap_vector .
func TestHardCap_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]string{
		{"name": "hard_cap", "sql": hardCap},
		{"name": "bytes", "sql": hardCapBytesSQL},
		{"name": "receipts", "sql": receiptsSQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "prune-message-bodies-ops.json")
	if os.Getenv("WRITE_PRUNE_BODIES_VECTORS") == "1" {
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
		t.Fatal("the statements changed: WRITE_PRUNE_BODIES_VECTORS=1 go test -count=1 -run TestHardCap_vector .")
	}
}
