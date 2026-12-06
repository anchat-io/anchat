//go:build !wasip1

// The exact commit message-request.accept sends, as shared vectors
// (tests/vectors/message-request-accept-ops.json): this test fails when the code
// no longer produces them, and tests/specs/message-request-accept-sql.test.ts RUNS
// them against a real SQLite with db/schema.server.sql — the guard, the
// accept, the rooms and the audiences it owes. Regenerate after a
// deliberate change:
// WRITE_MESSAGE_REQUEST_ACCEPT_VECTORS=1 go test -count=1 -run TestAccept_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

func lastCommit(t *testing.T) json.RawMessage {
	t.Helper()
	if len(oh.Host.TxOps) == 0 {
		t.Fatal("no commit")
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[len(oh.Host.TxOps)-1]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

func TestAccept_vectors(t *testing.T) {
	// A paid creator: no member cap (the commit's statements do not grow with
	// the group, executed with hundreds of members).
	script(acceptGroup, invited)
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`}
	oh.RunMain(t, main, acceptGroup)
	got := []sqlVector{{"user-2 accepts g1", lastCommit(t)}}

	// A Free creator: the group takes five accepted members.
	script(acceptGroup, invited)
	oh.RunMain(t, main, acceptGroup)
	got = append(got, sqlVector{"user-2 accepts g1 of a Free creator", lastCommit(t)})

	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "message-request-accept-ops.json")
	if os.Getenv("WRITE_MESSAGE_REQUEST_ACCEPT_VECTORS") == "1" {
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
		t.Fatal("the accept's statements changed: run tests/specs/message-request-accept-sql against the new ones — " +
			"WRITE_MESSAGE_REQUEST_ACCEPT_VECTORS=1 go test -count=1 -run TestAccept_vectors .")
	}
}
