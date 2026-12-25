//go:build !wasip1

// The exact commit join-request.create sends, as shared vectors
// (tests/vectors/join-request-create-ops.json): this test fails when the code
// no longer produces them, and tests/specs/join-request-create-sql.test.ts RUNS
// them against a real SQLite with db/schema.server.sql — the guard, the
// upsert and the inboxes it owes. Regenerate after a
// deliberate change:
// WRITE_JOIN_REQUEST_CREATE_VECTORS=1 go test -count=1 -run TestJoinRequest_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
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

// theBanRead is the read that asks whether the group bans the requester, in the vectors' shape.
func theBanRead(t *testing.T) json.RawMessage {
	t.Helper()
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM group_bans") {
			var args []interface{}
			if err := json.Unmarshal([]byte(q.Args), &args); err != nil {
				t.Fatal(err)
			}
			out, err := json.Marshal([]map[string]interface{}{{"kind": "query", "sql": q.Query, "args": args}})
			if err != nil {
				t.Fatal(err)
			}
			return out
		}
	}
	t.Fatal("no read of the group's bans")
	return nil
}

func TestJoinRequest_vectors(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.ClockMs = 1760000000000
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	oh.RunMain(t, main, body)
	got := []sqlVector{{"user-2 asks", lastCommit(t)}, {"group's ban of user-2", theBanRead(t)}}

	// The owner of conv-1, removed by an admin, asks to come back
	// (tests/specs/participant-role-return.test.ts runs it after the removal).
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.ClockMs = 1760000000000
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, oh.NoRecord, openGroup, `{"rows":[]}`, `{"rows":[]}`, `[]`, `[{"user_id":"user-1"}]`}
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	oh.RunMain(t, main, `{"conversation_id":"conv-1","user_id":"user-1","participant_id":"conv-1:user-1",`+
		`"requested_at":"2026-10-28T13:00:00.000Z"}`)
	got = append(got, sqlVector{"user-1 asks conv-1", lastCommit(t)})

	// user-2 asks again, a later attempt, while its first request may still be open:
	// tests/specs/join-request-create-sql.test.ts runs it after the first.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.ClockMs = 1760000060000
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	oh.RunMain(t, main, `{"conversation_id":"g1","user_id":"user-2","participant_id":"p-2",`+
		`"requested_at":"2026-10-06T10:05:00.000Z"}`)
	got = append(got, sqlVector{"user-2 asks again", lastCommit(t)})

	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "join-request-create-ops.json")
	if os.Getenv("WRITE_JOIN_REQUEST_CREATE_VECTORS") == "1" {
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
		t.Fatal("the request's statements changed: run tests/specs/join-request-create-sql against the new ones — " +
			"WRITE_JOIN_REQUEST_CREATE_VECTORS=1 go test -count=1 -run TestJoinRequest_vectors .")
	}
}
