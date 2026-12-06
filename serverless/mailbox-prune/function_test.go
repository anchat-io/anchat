//go:build !wasip1

// The delivery plane's retention: each pass a batch at a time, a
// loss recorded in the commit that makes it, the cutoffs read once.
package main

import (
	"encoding/json"
	"regexp"
	"strings"
	"testing"
	"time"

	oh "anchat/serverless/oramahost"
)

var clock = time.Date(2026, 11, 8, 12, 0, 0, 0, time.UTC).UnixMilli()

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

func affected(n ...int) string {
	results := make([]map[string]interface{}, len(n))
	for i, v := range n {
		results[i] = map[string]interface{}{"kind": "exec", "rows_affected": v}
	}
	b, _ := json.Marshal(map[string]interface{}{"committed": true, "results": results})
	return string(b)
}

// readBatch scripts one batch read: n deposits of mailbox m from seq 1, each
// with the refund of door d ("" for none).
func readBatch(m string, n int, d string) string {
	key := oh.TestMailboxRefundKey()
	rows := make([]map[string]interface{}, n)
	for i := range rows {
		dep := strings.Repeat(string(rune('0'+i%10)), 31) + string(rune('a'+i%6))
		row := map[string]interface{}{"mailbox_id": m, "seq": i + 1, "deposit_id": dep, "refund": nil}
		if d != "" {
			row["refund"] = oh.DepositRefund(key, m, dep, oh.DoorStoredTag(key, d))
		}
		rows[i] = row
	}
	b, _ := json.Marshal(map[string]interface{}{"rows": rows})
	return string(b)
}

func TestPrune_everyPassWithItsCutoff(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.SetTestMailboxRefundKey()
	mbox, door := strings.Repeat("b", 32), strings.Repeat("d", 32)
	// The deposits: a full batch, then two, then the read finds none.
	oh.Host.QueryResults = []string{readBatch(mbox, oh.PruneBatchRows, door), readBatch(mbox, 2, ""), `{"rows":[]}`}
	oh.Host.TxResults = []string{affected(1, 1, oh.PruneBatchRows, 1, 0), affected(0, 1, 2, 0, 1), affected(4), affected(0), affected(2), affected(9), affected(7)}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ok":true`) || len(oh.Host.TxOps) != 7 {
		t.Fatalf("six passes, the deposits' in two batches: %d commits, %s", len(oh.Host.TxOps), out)
	}
	nowMin := clock / 60000
	if !strings.Contains(oh.Host.Queries[0].Args, `[`+strings.TrimSpace(jsonNum(nowMin-30*24*60))+`,500]`) {
		t.Fatalf("thirty days, the batch size: %s", oh.Host.Queries[0].Args)
	}
	first := commitOps(t, 0)
	// MUTATION: the deposits deleted before the line moves — the pull would
	// read a loss as nothing having come.
	// MUTATION: the refunds after the delete — they count nothing, and a pruned door stays shut.
	// MUTATION: the filling marks not cleared — a mailbox drained by
	// the prune never tells its device again.
	if len(first) != 5 || !strings.Contains(first[0].SQL, "UPDATE mailbox_door_stored") ||
		!strings.Contains(first[1].SQL, "UPDATE mailbox_seq") || !strings.Contains(first[1].SQL, "pruned_below") ||
		!strings.Contains(first[2].SQL, "DELETE FROM deposits") || !strings.Contains(first[3].SQL, "DELETE FROM mailbox_door_stored") ||
		!strings.Contains(first[4].SQL, "SET filling = 0") {
		t.Fatalf("the refunds, the line, the delete, the counters at zero, the marks: %v", first)
	}
	tag := oh.DoorStoredTag(oh.TestMailboxRefundKey(), door)
	refunds, _ := first[0].Args[0].(string)
	// MUTATION: refunded by the door id — the counter is keyed by the tag alone.
	if !strings.Contains(refunds, `"t":"`+tag+`"`) || strings.Contains(refunds, door) || strings.Count(refunds, `"s":`) != oh.PruneBatchRows {
		t.Fatalf("every read deposit refunded to its door's tag: %.200s", refunds)
	}
	// A batch of deposits stored before the counters refunds nothing.
	if second := commitOps(t, 1); second[0].Args[0] != "[]" || !strings.Contains(second[1].Args[0].(string), `"s":2`) {
		t.Fatalf("nothing to refund, the line still moves: %v", second)
	}
	want := map[int]interface{}{
		2: float64(nowMin - 1440),   // doors a day past their expiry
		3: float64(202610),          // intro spends of epochs before the previous month
		4: float64(202610),          // lookup spends, the same rule
		5: float64(nowMin/1440 - 1), // issuance counts two days
		6: float64(clock - 24*3600*1000),
	}
	for i, arg := range want {
		if got := commitOps(t, i)[0].Args[0]; got != arg {
			t.Fatalf("commit %d: cutoff %v, want %v (%s)", i, got, arg, commitOps(t, i)[0].SQL)
		}
	}
	// MUTATION: the lookup pass dropped — spent lookup tokens kept for ever.
	if !strings.Contains(commitOps(t, 4)[0].SQL, "DELETE FROM lookup_spent") {
		t.Fatal("the lookup spends are pruned")
	}
	if !strings.Contains(commitOps(t, 6)[0].SQL, "'dep:'") {
		t.Fatal("only the doors' deposit stamps")
	}
	for _, l := range oh.Host.Logs {
		if hex32.MatchString(l) {
			t.Fatalf("counters only, no id: %q", l)
		}
	}
}

var hex32 = regexp.MustCompile(`[0-9a-f]{32}`)

func jsonNum(n int64) string { b, _ := json.Marshal(n); return string(b) }

// No key: the deposits pass does not run (named, the run's error); the others do.
func TestPrune_noRefundKeyStopsTheDepositsPassAlone(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.TxResults = []string{affected(4), affected(0), affected(2), affected(9), affected(7)}
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: pruned without the key — every pruned deposit's door keeps its count for ever.
	if !strings.Contains(out, "pass deposits failed") || !strings.Contains(strings.Join(oh.Host.Logs, "\n"), "mailbox_refund_key_missing") ||
		len(oh.Host.TxOps) != 5 ||
		strings.Contains(strings.Join(oh.Host.TxOps, " "), "DELETE FROM deposits") {
		t.Fatalf("the deposits untouched, the five other passes run: %d commits, %s", len(oh.Host.TxOps), out)
	}
}

func TestPrune_vector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-prune-ops.json", []oh.OpsVectorEntry{
		{Name: "deposit batch", Kind: "query", SQL: depositBatchSQL},
		{Name: "advance pruned_below", Kind: "exec", SQL: advancePrunedBelowSQL},
		{Name: "delete below the line", Kind: "exec", SQL: deleteBelowLineSQL},
		{Name: "doors", Kind: "exec", SQL: deleteDoorsSQL},
		{Name: "intro spends", Kind: "exec", SQL: deleteSpentSQL},
		{Name: "lookup spends", Kind: "exec", SQL: deleteLookupSpentSQL},
		{Name: "intro issued", Kind: "exec", SQL: deleteIssuedSQL},
		{Name: "deposit stamps", Kind: "exec", SQL: deleteDepositStampsSQL},
	})
}
