//go:build !wasip1

// The exact statements reaction.add commits, as shared vectors
// (tests/vectors/reaction-add-ops.json): this test fails when the code no longer
// produces them, and tests/specs/reaction-add-sql.test.ts RUNS them against a real
// SQLite with db/schema.server.sql. Regenerate after a
// deliberate change:
// WRITE_REACTION_ADD_VECTORS=1 go test -count=1 -run TestReactionAdd_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	oh "anchat/serverless/oramahost"
)

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

// commitOf runs `body` with the host scripted by `prepare` (and a fixed clock,
// so the vectors are the same on every run) and returns the commit it sent.
func commitOf(t *testing.T, prepare func(), body string) json.RawMessage {
	t.Helper()
	prepare()
	oh.Host.ClockMs = 1790000000000
	oh.RunMain(t, main, body)
	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("want one commit, got %d", len(oh.Host.TxOps))
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

// scriptOn scripts a reaction by user-1, a member, from the session's device `did`.
func scriptOn(did string) {
	script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto)
	oh.Host.CallerDeviceID = did
}

// reactIDs are the vectors' reaction ids, UUIDs as reaction-add requires.
var reactIDs = map[string]string{
	"a1": "00000000-0000-4000-8000-0000000000a1",
	"a2": "00000000-0000-4000-8000-0000000000a2",
	"b1": "00000000-0000-4000-8000-0000000000b1",
	"b2": "00000000-0000-4000-8000-0000000000b2",
}

// reactOf is user-1's reaction `emoji` on m-1 under the id named `id`, decided at `base`.
func reactOf(id, emoji string, base int) string {
	return `{"reaction_id":"` + reactIDs[id] + `","message_id":"m-1","conversation_id":"c-1","user_id":"user-1",` +
		`"emoji":"` + emoji + `","created_at":"2026-10-31T10:00:00.000Z","base_seq":` + strconv.Itoa(base) + `}`
}

func TestReactionAdd_vectors(t *testing.T) {
	got := []sqlVector{
		{"react r-1", commitOf(t, func() { script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto) }, react)},
		// The same user reacting again, later, with another reaction: run
		// after a removal by tests/specs/reaction-remove-sql.
		{"react r-2", commitOf(t, func() { script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto) },
			`{"reaction_id":"00000000-0000-4000-8000-000000000002","message_id":"m-1","conversation_id":"c-1","user_id":"user-1",`+
				`"emoji":"🔥","created_at":"2026-10-23T11:00:00.000Z","base_seq":7}`)},
		// Two devices of user-1 reacting to m-1, RUN with
		// reaction.remove's by tests/specs/reaction-remove-sql.
		{"A adds 👍 at base 0", commitOf(t, func() { scriptOn("did-A") }, reactOf("a1", "👍", 0))},
		{"A adds ❤️ at base 1", commitOf(t, func() { scriptOn("did-A") }, reactOf("a2", "❤️", 1))},
		{"B adds 🔥 at base 1", commitOf(t, func() { scriptOn("did-B") }, reactOf("b1", "🔥", 1))},
		{"B adds 🔥 at base 3", commitOf(t, func() { scriptOn("did-B") }, reactOf("b2", "🔥", 3))},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "reaction-add-ops.json")
	if os.Getenv("WRITE_REACTION_ADD_VECTORS") == "1" {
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
		t.Fatal("reaction.add's statements changed: run tests/specs/reaction-add-sql against the new ones — " +
			"WRITE_REACTION_ADD_VECTORS=1 go test -count=1 -run TestReactionAdd_vectors .")
	}
}
