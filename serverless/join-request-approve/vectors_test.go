//go:build !wasip1

// The exact commit join-request.approve sends, as shared vectors
// (tests/vectors/join-request-approve-ops.json): this test fails when the code
// no longer produces them, and tests/specs/join-request-approve-sql.test.ts RUNS
// them against a real SQLite with db/schema.server.sql — the guard, the
// link, the rooms and the audiences it owes. Regenerate after a
// deliberate change:
// WRITE_JOIN_REQUEST_APPROVE_VECTORS=1 go test -count=1 -run TestApprove_vectors .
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

func TestApprove_vectors(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = approveReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, signedApprove)
	got := []sqlVector{{"approve user-2 signed", lastCommit(t)}}

	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isAdmin, owner, noTier, noTier}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, unsignedApprove)
	got = append(got, sqlVector{"approve user-2 unsigned", lastCommit(t)})

	// The same approval in a VIP creator's group: past five, held to the group's
	// ceiling.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isAdmin, owner, noTier, `{"rows":[{"tier":"VIP"}]}`}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, unsignedApprove)
	got = append(got, sqlVector{"approve user-2 unsigned in a paid group", lastCommit(t)})

	// User-2, the group's admin, approves user-1's request to come back
	// (tests/specs/participant-role-return.test.ts runs it after the request).
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{`[{"user_id":"user-2","is_active":1}]`, oh.NoRecord, isAdmin, owner, noTier, noTier}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, `{"conversation_id":"conv-1","participant_id":"conv-1:user-1","requester_user_id":"user-1",`+
		`"nonce":"n-1","approved_at":"2026-10-28T14:00:00.000Z"}`)
	got = append(got, sqlVector{"user-2 approves user-1 in conv-1", lastCommit(t)})

	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "join-request-approve-ops.json")
	if os.Getenv("WRITE_JOIN_REQUEST_APPROVE_VECTORS") == "1" {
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
		t.Fatal("the approval's statements changed: run tests/specs/join-request-approve-sql against the new ones — " +
			"WRITE_JOIN_REQUEST_APPROVE_VECTORS=1 go test -count=1 -run TestApprove_vectors .")
	}
}
