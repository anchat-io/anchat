//go:build !wasip1

// The wake a fetch owes a device whose one-time prekey pool it left low, and the note that keeps it one. The statements are written as
// shared vectors (tests/vectors/prekey-low-wake-ops.json) that
// tests/specs/prekey-low-wake-sql RUNS against db/schema.server.sql.
// Regenerate after a deliberate change:
// WRITE_PREKEY_LOW_WAKE_VECTORS=1 go test -run TestPrekeyLowWake_vectors .
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPrekeyLowWater_isEachPoolsOwnMark(t *testing.T) {
	// MUTATION: the pools' marks swapped — a call pool judged against the msg
	// mark is woken for at 15 keys, which its device (refilling below 10) ignores.
	if PrekeyLowWater("msg") != PrekeyLowWaterMsg || PrekeyLowWater("call") != PrekeyLowWaterCall {
		t.Fatal("each pool is judged against its own mark")
	}
	defer func() {
		if recover() == nil {
			t.Fatal("a pool nobody defined is this code's fault and panics, never a client's")
		}
	}()
	PrekeyLowWater("sfu")
}

func TestPrekeyLowWakeOps_oweTwoWakesThenNoteThemInThatOrder(t *testing.T) {
	ops := PrekeyLowWakeOps("u1", "d1", "msg")
	if len(ops) != 3 {
		t.Fatalf("the live frame, the push trigger, the note; got %d statements", len(ops))
	}
	// MUTATION: the note first — the owed rows' condition (no note) then reads
	// the note it just wrote and owes nothing, ever.
	if !strings.Contains(ops[0].SQL, "INTO fanout_owed") || !strings.Contains(ops[1].SQL, "INTO fanout_owed") ||
		!strings.Contains(ops[2].SQL, "INTO prekey_low_wake") {
		t.Fatalf("the owed rows come before the note they read; got %v", []string{ops[0].SQL, ops[1].SQL, ops[2].SQL})
	}
	// MUTATION: `<=` for `<` — a wake at the mark itself, which the device (it
	// refills only BELOW it) leaves unanswered, with the note standing.
	for i, op := range ops {
		if !strings.Contains(op.SQL, ") < ?") || strings.Contains(op.SQL, "<= ?") {
			t.Fatalf("statement %d: low is strictly below the mark, as the client counts it:\n%s", i, op.SQL)
		}
	}
	// Both owed rows are one change's: one key, so the wake is one.
	if ops[0].Args[0] != PrekeyLowChangeKey("u1", "d1") || ops[1].Args[0] != PrekeyLowChangeKey("u1", "d1") {
		t.Fatalf("one key a device; got %v and %v", ops[0].Args[0], ops[1].Args[0])
	}
	if ops[0].Args[1] != "user/u1/account" || ops[1].Args[1] != PrekeysLowTopic {
		t.Fatalf("the frame goes to the account topic, the trigger to its own; got %v, %v", ops[0].Args[1], ops[1].Args[1])
	}
}

func TestPrekeyLowWakeOps_theLiveFrameIsTheEphemeralShapeTheClientTakes(t *testing.T) {
	ops := PrekeyLowWakeOps("u1", "d1", "call")
	var frame struct {
		Kind  string                 `json:"kind"`
		Topic string                 `json:"topic"`
		Data  map[string]interface{} `json:"data"`
	}
	if err := json.Unmarshal([]byte(ops[0].Args[3].(string)), &frame); err != nil {
		t.Fatal(err)
	}
	// MUTATION: a seq on it — the client takes a frame with a seq as a hint to
	// read a log that has no such event.
	if frame.Kind != "event" || frame.Topic != "user/u1/account" ||
		frame.Data["type"] != "prekeys.low" || frame.Data["device_id"] != "d1" || frame.Data["seq"] != nil {
		t.Fatalf("an ephemeral event naming the device; got %+v", frame)
	}
	var trig struct {
		Kind string `json:"kind"`
		Data struct {
			Type string            `json:"type"`
			IDs  map[string]string `json:"ids"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(ops[1].Args[3].(string)), &trig); err != nil {
		t.Fatal(err)
	}
	if trig.Kind != "event" || trig.Data.Type != "prekeys.low" ||
		trig.Data.IDs["user_id"] != "u1" || trig.Data.IDs["device_id"] != "d1" {
		t.Fatalf("the trigger names the account and the device; got %+v", trig)
	}
	// And the pool's own mark reaches the condition: call is 10. (After the
	// change key, topic, type, data and the two change keys the carried count
	// reads.)
	if ops[0].Args[9] != PrekeyLowWaterCall {
		t.Fatalf("the condition's mark is the pool's; got %v", ops[0].Args[9])
	}
}

func TestPrekeyLowClearOp_judgesBothPoolsAgainstTheirMarks(t *testing.T) {
	op := PrekeyLowClearOp("u1", "d1")
	// MUTATION: one pool only — a device refilled in msg is forgotten while its
	// call pool is low, and is never woken for it.
	if !strings.Contains(op.SQL, "pool = 'msg'") || !strings.Contains(op.SQL, "pool = 'call'") ||
		strings.Count(op.SQL, ">= ?") != 2 {
		t.Fatalf("both pools, each at or above its mark:\n%s", op.SQL)
	}
	if op.Args[4] != PrekeyLowWaterMsg || op.Args[7] != PrekeyLowWaterCall {
		t.Fatalf("each against its own; got %v", op.Args)
	}
}

type prekeyWakeVector struct {
	Name string `json:"name"`
	Ops  []DBOp `json:"ops"`
}

func TestPrekeyLowWake_vectors(t *testing.T) {
	got := []prekeyWakeVector{
		{"wake msg", PrekeyLowWakeOps("u1", "d1", "msg")},
		{"wake call", PrekeyLowWakeOps("u1", "d1", "call")},
		{"clear", []DBOp{PrekeyLowClearOp("u1", "d1")}},
		{"marked", []DBOp{Query(PrekeyLowMarkedSQL, "u1", "d1")}},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "prekey-low-wake-ops.json")
	if os.Getenv("WRITE_PREKEY_LOW_WAKE_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the wake statements changed: run tests/specs/prekey-low-wake-sql against the new ones — " +
			"WRITE_PREKEY_LOW_WAKE_VECTORS=1 go test -run TestPrekeyLowWake_vectors .")
	}
}
