//go:build !wasip1

// The exact statements reaction.remove commits, as shared vectors
// (tests/vectors/reaction-remove-ops.json): this test fails when the code no
// longer produces them, and tests/specs/reaction-remove-sql.test.ts RUNS them
// against a real SQLite with db/schema.server.sql, after and before
// reaction.add's own. Regenerate after a deliberate change:
// WRITE_REACTION_REMOVE_VECTORS=1 go test -count=1 -run TestReactionRemove_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestReactionRemove_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	script(`[{"c":1}]`, `[{"sender_id":"user-2"}]`, oh.TxAuto)
	oh.Host.ClockMs = 1790000000000
	oh.RunMain(t, main, unreact)
	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("want one commit, got %d", len(oh.Host.TxOps))
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	// The read the catch-up pages make of a message's reactions,
	// run after the removal by the spec: it must hand back the removed row.
	read, err := json.Marshal([]oh.DBOp{oh.ReactionsOfMessagesOp([]interface{}{"m-1"})})
	if err != nil {
		t.Fatal(err)
	}
	// Two devices of user-1 removing their reaction on m-1, RUN
	// with reaction.add's by the spec.
	removal := func(did, nonce string, base int) json.RawMessage {
		script(`[{"c":1}]`, `[{"sender_id":"user-2"}]`, oh.TxAuto)
		oh.Host.ClockMs = 1790000000000
		oh.Host.CallerDeviceID = did
		oh.RunMain(t, main, `{"reaction_id":"r-x","message_id":"m-1","conversation_id":"c-1","user_id":"user-1",`+
			`"emoji":"👍","nonce":"`+nonce+`","base_seq":`+strconv.Itoa(base)+`}`)
		if len(oh.Host.TxOps) != 1 {
			t.Fatalf("%s: want one commit, got %d", nonce, len(oh.Host.TxOps))
		}
		var b struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &b); err != nil {
			t.Fatal(err)
		}
		return b.Ops
	}
	out, err := json.MarshalIndent([]vector{
		{"unreact r-1", batch.Ops},
		{"pages read m-1", read},
		{"A removes at base 1", removal("did-A", "rm-a1", 1)},
		{"B removes at base 1", removal("did-B", "rm-b1", 1)},
		// Seen on phones: two devices undoing one reaction.
		{"iPhone removes at base 1", removal("did-A", "r-x:remove:iphone", 1)},
		{"Pixel removes at base 1", removal("did-B", "r-x:remove:pixel", 1)},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "reaction-remove-ops.json")
	if os.Getenv("WRITE_REACTION_REMOVE_VECTORS") == "1" {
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
		t.Fatal("reaction.remove's statements changed: run tests/specs/reaction-remove-sql against the new ones — " +
			"WRITE_REACTION_REMOVE_VECTORS=1 go test -count=1 -run TestReactionRemove_vectors .")
	}
}
