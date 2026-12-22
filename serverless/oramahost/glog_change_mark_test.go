//go:build !wasip1

package oramahost

import (
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

// glogMarkRows is the answer of glogChangeMarkSQL for a log row carrying `mark`.
func glogMarkRows(mark string) []map[string]interface{} {
	return []map[string]interface{}{{"commit_mark": mark}}
}

// glogMarkReads runs the three reads that answer `change_mark` against a log
// row whose commit mark is `mark`, and answers each one's value ("" when absent),
// with the batch each read its rows in.
func glogMarkReads(t *testing.T, f glogFx, mark string) (map[string]string, map[string][]TxOp, map[string]string) {
	t.Helper()
	marks := []map[string]interface{}{}
	if mark != "" {
		marks = glogMarkRows(mark)
	}
	got := map[string]string{}
	batches := map[string][]TxOp{}
	raw := map[string]string{}
	for _, read := range []struct {
		name string
		rows string
		run  func()
		body map[string]interface{}
	}{
		{GlogFnRead, BatchOf(marks, []map[string]interface{}{{"rev": 0, "prev_hash": glogHex(GlogZero), "entry_hash": "e0",
			"clear": "Zw==", "sealed_hash": "s0", "removal_hash": "r0", "receipt": "g0", "at_day": glogDay}}, []map[string]interface{}{}),
			func() { glogRunRead(GlogFakeCrypto{}) }, map[string]interface{}{"since_rev": 5}},
		{GlogFnSlotIndex, BatchOf(marks, []map[string]interface{}{}, []map[string]interface{}{}),
			func() { glogRunSlotIndex(GlogFakeCrypto{}) }, map[string]interface{}{}},
		{"group-log-box-index", BatchOf(marks, []map[string]interface{}{}),
			func() { glogRunBoxIndex(GlogFakeCrypto{}) }, map[string]interface{}{}},
	} {
		glogHost()
		Host.TxResults = []string{TxAuto}
		Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}), read.rows}
		body := map[string]interface{}{"log_id": f.logHex(), "read_token": "h0"}
		for k, v := range read.body {
			body[k] = v
		}
		ans := run(t, read.run, glogBody(body))
		r := result(ans)
		if r == nil {
			t.Fatalf("%s answered: %v", read.name, ans)
		}
		got[read.name], _ = r["change_mark"].(string)
		batches[read.name] = glogTx(t, 2)
		b, _ := json.Marshal(ans)
		raw[read.name] = string(b)
	}
	return got, batches, raw
}

func glogWantMark(f glogFx, mark string) string {
	return glogHex(glogH(glogCat([]byte(GlogChangeMarkLabel), f.logID, []byte(mark))))
}

func TestGlogReads_answerTheLogsChangeMark(t *testing.T) {
	f := newGlogFx()
	before := "00112233445566778899aabbccddeeff"
	got, batches, raw := glogMarkReads(t, f, before)
	want := glogWantMark(f, before)
	for name, v := range got {
		// MUTATION: no change_mark answered — every start walks every group's slots and boxes.
		if v != want || len(v) != 64 {
			t.Fatalf("%s answers the change mark: %q, want %q", name, v, want)
		}
		if _, err := hex.DecodeString(v); err != nil {
			t.Fatalf("%s: the mark is hex: %v", name, err)
		}
		// MUTATION: the raw commit mark served — the guard of a commit's own statements leaves.
		if strings.Contains(raw[name], before) {
			t.Fatalf("%s serves the raw commit mark: %s", name, raw[name])
		}
		ops := batches[name]
		// MUTATION: the mark read after the rows, or in its own call — a write between them
		// leaves a mark newer than the rows answered.
		if len(ops) < 2 || ops[0].SQL != glogChangeMarkSQL || ops[0].Args[0] != f.logHex() {
			t.Fatalf("%s reads the mark first in the rows' own batch: %v", name, ops)
		}
		for _, op := range ops[1:] {
			if op.SQL == glogChangeMarkSQL {
				t.Fatalf("%s reads the mark once: %v", name, ops)
			}
		}
	}
	// A row with no mark answers none, never an empty or a zero value.
	none, _, _ := glogMarkReads(t, f, "")
	for name, v := range none {
		if v != "" {
			t.Fatalf("%s with no mark: %q", name, v)
		}
	}
}

func TestGlogReads_theChangeMarkMovesWithEveryCommitOnTheLog(t *testing.T) {
	f := newGlogFx()
	before := "00112233445566778899aabbccddeeff"
	was, _, _ := glogMarkReads(t, f, before)

	// The mark each kind of write commits, as the log's row then carries it.
	written := map[string]string{}
	{
		e := GlogBuild(f.clear(nil), GlogClass16K, nil, nil, nil)
		glogHost()
		Host.BatchResults = []string{glogStateBatch(f.logRow(), nil, true, nil, nil)}
		Host.TxResults = []string{TxAuto}
		if ans := run(t, appendMain, f.tokenBody(e, []string{"h0"}, nil)); result(ans) == nil {
			t.Fatalf("the append lands: %v", ans)
		}
		written["append"] = CommitWith(t, "SET tail_rev = ?")[0].Args[9].(string)
	}
	{
		blob := make([]byte, GlogSlotBytes)
		glogHost()
		Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}, []map[string]interface{}{},
			[]map[string]interface{}{{"token_pub": "t"}}, []map[string]interface{}{})}
		Host.TxResults = []string{TxAuto}
		body := glogBody(map[string]interface{}{"log_id": f.logHex(), "set_gen": 2, "expected_put_count": 0, "blob": glogB64Enc(blob),
			"token_pub": GlogPubHex(f.token), "sig_token": GlogSignB64(f.token, GlogSlotMsg(f.logID, 2, 0, blob)), "write_tokens": []string{"h0"}})
		if ans := run(t, func() { glogRunSlotPut(GlogFakeCrypto{}) }, body); result(ans) == nil {
			t.Fatalf("the slot put lands: %v", ans)
		}
		written["slot"] = CommitWith(t, "UPDATE group_logs SET commit_mark")[0].Args[0].(string)
	}
	{
		blob := make([]byte, 1700)
		blob[0] = 1
		glogHost()
		Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}, []map[string]interface{}{{"token_pub": "t"}},
			[]map[string]interface{}{}, []map[string]interface{}{{"n": 0}}, []map[string]interface{}{})}
		Host.TxResults = []string{TxAuto}
		body := glogBody(map[string]interface{}{"log_id": f.logHex(), "set_gen": 2, "blob": glogB64Enc(blob),
			"token_pub": GlogPubHex(f.token), "sig_token": GlogSignB64(f.token, GlogBoxPutMsg(f.logID, 2, blob)), "write_tokens": []string{"h0"}})
		if ans := run(t, func() { glogRunBoxPut(GlogFakeCrypto{}) }, body); result(ans) == nil {
			t.Fatalf("the box put lands: %v", ans)
		}
		written["box"] = CommitWith(t, "UPDATE group_logs SET commit_mark")[0].Args[0].(string)
	}
	for write, mark := range written {
		if mark == "" || mark == before {
			t.Fatalf("a %s commits a fresh mark: %q", write, mark)
		}
		now, _, _ := glogMarkReads(t, f, mark)
		for name, v := range now {
			// MUTATION: the mark of the tail alone — a slot or a box put leaves every read's
			// value where it was, and the reader never looks at the new slot or box.
			if v == was[name] || v != glogWantMark(f, mark) {
				t.Fatalf("after a %s, %s answers a new mark: %q (was %q)", write, name, v, was[name])
			}
		}
	}
	// The same value on all three answers while nothing is written.
	if was[GlogFnRead] != was[GlogFnSlotIndex] || was[GlogFnRead] != was["group-log-box-index"] {
		t.Fatalf("one log state, one mark: %v", was)
	}
}

func TestGlogReads_anOwnerKeyReadCarriesTheChangeMark(t *testing.T) {
	f := newGlogFx()
	mark := "ffeeddccbbaa99887766554433221100"
	minute := glogClock / 60000
	for _, read := range []struct {
		name string
		hash []byte
		body map[string]interface{}
		rows string
		run  func()
	}{
		{GlogFnRead, glogH(GlogReadReq(f.logID, 5, false, 0)), map[string]interface{}{"since_rev": 5},
			BatchOf(glogMarkRows(mark), []map[string]interface{}{{"rev": 0, "prev_hash": glogHex(GlogZero), "entry_hash": "e0",
				"clear": "Zw==", "sealed_hash": "s0", "removal_hash": "r0", "receipt": "g0", "at_day": glogDay}}, []map[string]interface{}{}),
			func() { glogRunRead(GlogFakeCrypto{}) }},
		{GlogFnSlotIndex, glogH(GlogSlotIndexReq(f.logID)), map[string]interface{}{},
			BatchOf(glogMarkRows(mark), []map[string]interface{}{}, []map[string]interface{}{}),
			func() { glogRunSlotIndex(GlogFakeCrypto{}) }},
	} {
		oc := map[string]interface{}{"minute": minute, "counter": 1,
			"sig": GlogSignB64(f.owner, GlogOwnerCallMsg(read.name, f.logID, read.hash, minute, 1))}
		body := map[string]interface{}{"log_id": f.logHex(), "owner_call": oc}
		for k, v := range read.body {
			body[k] = v
		}
		glogHost()
		Host.BatchResults = []string{BatchOf([]map[string]interface{}{f.logRow()}), glogOwnerRows(false, 0, 0), read.rows}
		Host.TxResults = []string{TxAuto}
		ans := run(t, read.run, glogBody(body))
		if got, _ := result(ans)["change_mark"].(string); got != glogWantMark(f, mark) {
			t.Fatalf("an owner-key %s carries the mark: %v", read.name, ans)
		}
	}
}
