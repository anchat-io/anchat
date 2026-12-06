//go:build !wasip1

// The exact commit participant.add sends, as shared vectors
// (tests/vectors/participant-add-ops.json): this test fails when the code
// no longer produces them, and tests/specs/participant-add-sql.test.ts RUNS
// them against a real SQLite with db/schema.server.sql — the
// set-based upsert, the link and the audiences it owes. Regenerate after a
// deliberate change:
// WRITE_PARTICIPANT_ADD_VECTORS=1 go test -count=1 -run TestAdd_vectors .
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

func TestAdd_vectors(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	oh.RunMain(t, main, signedAdd)
	got := []sqlVector{{"add user-3 user-2 signed", lastCommit(t)}}

	// The same admission whose link adds user-3 alone (user-2 is in
	// the group already): the
	// commit is held to the link adding only whom it admits.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[]`)
	oh.Host.BatchResults = []string{oh.GuardReads(&genesis, admin, user3)}
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	oh.RunMain(t, main, signedAddOf(addOnlyUser3))
	got = append(got, sqlVector{"add user-3 user-2 signed, the link adds user-3", lastCommit(t)})

	// Everyone a group row can be, named in one admission: a new member, a
	// current one, a former one, a pending invitee, a requester.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	reads := unsignedReads()
	reads[7] = `[{"user_id":"M"},{"user_id":"P"},{"user_id":"R"}]` // present: two new seats, under the cap
	reads[9] = known(5)
	oh.Host.QueryResults = reads
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	oh.RunMain(t, main, `{"conversation_id":"g1","admin_user_id":"admin-1","user_ids":["X","M","L","P","R"],`+
		`"joined_at":"2026-10-04T11:00:00.000Z"}`)
	got = append(got, sqlVector{"add X M L P R", lastCommit(t)})

	// The same admission into a PREMIUM creator's group: the plan's cap is not
	// the one that stops it; the group's ceiling is.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	reads = unsignedReads()
	reads[6] = `{"rows":[{"tier":"PREMIUM"}]}`
	reads[7] = `[{"user_id":"M"},{"user_id":"P"},{"user_id":"R"}]`
	reads[9] = known(5)
	oh.Host.QueryResults = reads
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	oh.RunMain(t, main, `{"conversation_id":"g1","admin_user_id":"admin-1","user_ids":["X","M","L","P","R"],`+
		`"joined_at":"2026-10-04T11:00:00.000Z"}`)
	got = append(got, sqlVector{"add X M L P R to a paid group", lastCommit(t)})

	// A re-invitation into conv-1, whose owner by created_by is user-1
	// (tests/specs/participant-role-return.test.ts runs these after a departure).
	reinvite := func(name, jwt, caller, role, target string) {
		oh.ResetHost()
		oh.Host.CallerJWT = jwt
		oh.Host.QueryResults = []string{`[{"user_id":"` + caller + `","is_active":1}]`, oh.NoRecord, isAGroup,
			`[{"role":"` + role + `"}]`, `{"rows":[{"created_by":"user-1"}]}`, `{"rows":[]}`, `{"rows":[]}`, `[]`,
			`{"rows":[{"c":2}]}`, known(1)}
		oh.Host.TxResults = []string{budget, oh.TxAuto}
		oh.RunMain(t, main, `{"conversation_id":"conv-1","admin_user_id":"`+caller+`","user_ids":["`+target+`"],`+
			`"joined_at":"2026-10-28T12:00:00.000Z"}`)
		got = append(got, sqlVector{name, lastCommit(t)})
	}
	reinvite("user-1 re-invites user-2", "wallet-1", "user-1", "OWNER", "user-2")
	reinvite("user-2 re-invites user-1", "wallet-2", "user-2", "ADMIN", "user-1")

	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "participant-add-ops.json")
	if os.Getenv("WRITE_PARTICIPANT_ADD_VECTORS") == "1" {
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
		t.Fatal("the admission's statements changed: run tests/specs/participant-add-sql against the new ones — " +
			"WRITE_PARTICIPANT_ADD_VECTORS=1 go test -count=1 -run TestAdd_vectors .")
	}
}
