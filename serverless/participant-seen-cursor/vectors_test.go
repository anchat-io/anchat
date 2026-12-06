//go:build !wasip1

// participant.seen-cursor's commit as shared vectors
// (tests/vectors/participant-seen-cursor-ops.json), RUN against a real SQLite by
// tests/specs/participant-seen-cursor-sql.test.ts: the guard that one
// watermark advances at all, and the advance-only writes riding it. Regenerate after a deliberate change:
// WRITE_PARTICIPANT_SEEN_CURSOR_VECTORS=1 go test -count=1 -run TestSeenCursor_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSeenCursor_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	cases := []struct{ name, body string }{
		{"reaction to T2", `{"conversation_id":"c1","last_seen_reaction_at":"T2"}`},
		{"reaction to T0", `{"conversation_id":"c1","last_seen_reaction_at":"T0"}`},
		{"reaction T0 mention T2", `{"conversation_id":"c1","last_seen_reaction_at":"T0","last_seen_mention_at":"T2"}`},
		{"reaction to T2 in c2", `{"conversation_id":"c2","last_seen_reaction_at":"T2"}`},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-u"
		oh.Host.QueryResults = []string{`[{"user_id":"U","is_active":1}]`, oh.NoRecord, `[{"c":1}]`}
		oh.Host.TxResults = []string{oh.TxAuto}
		oh.Host.ClockMs = 1792764000000
		oh.RunMain(t, main, c.body)
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if len(oh.Host.TxOps) == 0 {
			t.Fatalf("%s: no commit", c.name)
		}
		if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "participant-seen-cursor-ops.json")
	if os.Getenv("WRITE_PARTICIPANT_SEEN_CURSOR_VECTORS") == "1" {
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
		t.Fatal("participant.seen-cursor's statements changed: run tests/specs/participant-seen-cursor-sql against the new ones — " +
			"WRITE_PARTICIPANT_SEEN_CURSOR_VECTORS=1 go test -count=1 -run TestSeenCursor_vectors .")
	}
}
