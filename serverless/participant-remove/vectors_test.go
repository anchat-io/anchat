//go:build !wasip1

// participant.remove's commit as shared vectors
// (tests/vectors/participant-remove-ops.json), RUN against a real SQLite with
// db/schema.server.sql by tests/specs/participant-remove-sql.test.ts: the
// guard, the rooms, the link and every audience are executed, not only matched
// as text. Regenerate after a deliberate change:
// WRITE_PARTICIPANT_REMOVE_VECTORS=1 go test -count=1 -run _vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestRemove_vectors(t *testing.T) {
	got := []sqlVector{
		{"user-1 leaves", commitOf(t, "wallet-1", selfLeave,
			[]string{leaver, oh.NoRecord, memberOfGroup, oh.NothingOwed})},
		{"user-1 leaves signed", commitOf(t, "wallet-1", signedLeave,
			[]string{leaver, oh.NoRecord, memberOfGroup, `[]`, oh.NothingOwed}, oh.GuardReads(&genesis, bob, user1))},
		{"admin-1 removes user-2", commitOf(t, "wallet-admin", adminRemoval,
			[]string{admin, oh.NoRecord, `[{"role":"ADMIN"}]`, notTheOwner, targetMember, oh.NothingOwed})},
	}
	// Departures from conv-1, whose owner by created_by is user-1
	// (tests/specs/participant-role-return.test.ts runs these before a return).
	const ownedByUser1 = `[{"conversation_type":"GROUP","created_by":"user-1"}]`
	departure := func(name, jwt, body string, reads ...string) {
		got = append(got, sqlVector{name, commitOf(t, jwt, body, append(reads, oh.NothingOwed))})
	}
	const at = `"removed_at":"2026-10-28T11:00:00.000Z"}`
	departure("user-2 leaves conv-1", "wallet-2",
		`{"conversation_id":"conv-1","target_user_id":"user-2",`+at,
		`[{"user_id":"user-2","is_active":1}]`, oh.NoRecord, ownedByUser1)
	departure("user-1 removes user-2", "wallet-1",
		`{"conversation_id":"conv-1","admin_user_id":"user-1","target_user_id":"user-2",`+at,
		`[{"user_id":"user-1","is_active":1}]`, oh.NoRecord, `[{"role":"OWNER"}]`, notTheOwner, targetMember)
	// No admin removes the group's owner: the read refuses
	// (TestRemove_bug916_noAdminRemovesTheGroupsOwner) and so does the commit's
	// guard (the SQL spec). The name stays because tests/specs/participant-role-return.test.ts
	// builds on it: it is the departure that leaves the state an owner an admin
	// removed BEFORE the server refused it left behind (devnet may hold such
	// rows) — the owner's row left, its OWNER role kept — and, run on a database
	// where created_by is user-1, it is user-1's own departure with no owner fact
	// in its guard (the owner's own leave is held by RefuseOwnerLeave, which the
	// mock answers "not the owner" here).
	departure("user-2 removes user-1", "wallet-1",
		`{"conversation_id":"conv-1","target_user_id":"user-1",`+at,
		`[{"user_id":"user-1","is_active":1}]`, oh.NoRecord, `[{"conversation_type":"GROUP","created_by":"user-2"}]`)
	// An admin's removal from a ROOM — the commit's owner guard
	// reads the room's parent group (tests/specs/participant-remove-sql.test.ts
	// hands the group over between the read and the commit).
	departure("admin-1 removes user-2 from room-1", "wallet-admin",
		`{"conversation_id":"room-1","admin_user_id":"admin-1","target_user_id":"user-2",`+at,
		admin, oh.NoRecord, `[{"role":"ADMIN"}]`, notTheOwner, targetMember)
	// A requester withdraws their pending join request (conv-1's
	// `asker`): admins-only data, told on the group's admins' topic alone.
	departure("asker withdraws", "wallet-asker",
		`{"conversation_id":"conv-1","target_user_id":"asker",`+at,
		`[{"user_id":"asker","is_active":1}]`, oh.NoRecord, memberOfGroup)
	// The read that says whether the target is the group's owner,
	// asked of admin-1's removal of user-2. The SQL spec runs it on SQLite — the
	// Go mock answers it with whatever the test scripts, so only that run proves
	// created_by of a GROUP (or of a room's parent) is what it reads.
	got = append(got, sqlVector{"owner read: admin-1 removes user-2", ownerReadOf(t, "wallet-admin", adminRemoval,
		[]string{admin, oh.NoRecord, `[{"role":"ADMIN"}]`, notTheOwner, targetMember, oh.NothingOwed})})
	writeOrCompare(t, got, "participant-remove-ops.json", "WRITE_PARTICIPANT_REMOVE_VECTORS")
}

// ownerReadOf runs the function on `body` and returns the owner read it made,
// as the one query of a vector.
func ownerReadOf(t *testing.T, jwt, body string, reads []string) json.RawMessage {
	t.Helper()
	oh.ResetHost()
	oh.Host.ClockMs = vectorClock
	oh.Host.CallerJWT = jwt
	oh.Host.QueryResults = reads
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, body)
	for _, q := range oh.Host.Queries {
		if !strings.Contains(q.Query, "AS owned") {
			continue
		}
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
	t.Fatalf("no owner read for %s", body)
	return nil
}

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

// vectorClock fixes the server's clock, so the statements are the same on
// every run.
const vectorClock = 1792742400000

// commitOf runs the function on `body` with `reads` answered in order and
// returns the statements of its commit — the transaction holding its record.
func commitOf(t *testing.T, jwt, body string, reads []string, batch ...string) json.RawMessage {
	t.Helper()
	oh.ResetHost()
	oh.Host.ClockMs = vectorClock
	oh.Host.CallerJWT = jwt
	oh.Host.QueryResults = reads
	oh.Host.BatchResults = batch
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, body)
	for _, raw := range oh.Host.TxOps {
		var tx struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &tx); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(tx.Ops), "INSERT INTO idempotency_log") {
			return tx.Ops
		}
	}
	t.Fatalf("no commit for %s", body)
	return nil
}

// writeOrCompare writes the vectors under `env`=1, and otherwise fails when
// the code no longer produces the ones the SQL spec runs.
func writeOrCompare(t *testing.T, got []sqlVector, file, env string) {
	t.Helper()
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", file)
	if os.Getenv(env) == "1" {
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
		t.Fatalf("the statements changed: run the SQL spec against the new ones — %s=1 go test -count=1 -run _vectors .", env)
	}
}
