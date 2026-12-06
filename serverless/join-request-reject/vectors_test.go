//go:build !wasip1

// The exact commit join-request.reject sends, as shared vectors
// (tests/vectors/join-request-reject-ops.json): this test fails when the code
// no longer produces them, and tests/specs/join-request-reject-sql.test.ts RUNS
// them against a real SQLite with db/schema.server.sql — the guard, the
// decline and the inboxes it owes. Regenerate after a
// deliberate change:
// WRITE_JOIN_REQUEST_REJECT_VECTORS=1 go test -count=1 -run TestReject_vectors .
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

func TestReject_vectors(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isAdmin}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, reject)
	got := []sqlVector{{"reject user-2", lastCommit(t)}}

	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "join-request-reject-ops.json")
	if os.Getenv("WRITE_JOIN_REQUEST_REJECT_VECTORS") == "1" {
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
		t.Fatal("the reject's statements changed: run tests/specs/join-request-reject-sql against the new ones — " +
			"WRITE_JOIN_REQUEST_REJECT_VECTORS=1 go test -count=1 -run TestReject_vectors .")
	}
}
