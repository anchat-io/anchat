//go:build !wasip1

// The snapshot's read of the members a page lists, as shared vectors
// (tests/vectors/sync-backfill-snapshot-ops.json), RUN against a real SQLite by
// tests/specs/sync-backfill-snapshot-sql.test.ts: whose rows a page carries is
// decided by these statements, so they are executed, not only matched as text, and the open join requests an admin's page states, and the caller's settings row. The conversations read is in the file because the other
// reads are scoped by what it returns. (The folders, filings and backgrounds
// left the server: account records.) Regenerate after a deliberate change:
// WRITE_BACKFILL_SNAPSHOT_VECTORS=1 go test -count=1 -run TestSnapshot_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSnapshot_vectors(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-1"}]`,
		`[{"registered_at_ms":1758700000000}]`,
	}
	// Page 0 of an account with two conversations and nothing else: the five
	// page-0 reads (account, settings, system notices, the suspension, privacy
	// exceptions), the conversations, then what a page of conversations reads.
	fillPage0(5)
	oh.Host.BatchResults = append(oh.Host.BatchResults,
		rows(`[{"conversation_id":"c1"},{"conversation_id":"c2"}]`),
		tipped(`[]`), // participants (each state read carries its tips first)
		tipped(`[]`), // floors
	)
	oh.RunMain(t, main, `{"cursor":0,"device_id":"ios-new"}`)

	// Each read is found by a piece of its SQL, or (`arg`) by a value it is
	// bound to, where the SQL is what the vector is there to check.
	want := []struct{ name, has, arg string }{
		// A topic's position: its newest event and its pruned mark, one statement.
		{"tips", "pruned_through AS max_seq FROM event_seq", ""},
		// And a topic whose state the snapshot does not carry: its mark alone.
		{"tips_with_marks", "AS max_seq FROM events", "user/user-1/requests"},
		{"conversations", "AS backfill_topic_tip", ""},
		// The conversations where the caller's own row still stands.
		{"own open conversations", "SELECT cp.conversation_id", ""},
		{"participants", "WHERE p.conversation_id IN", ""},
		// The caller's own settings row, the retired receipts switch derived in it.
		{"settings", "FROM user_settings WHERE user_id = ?", ""},
	}
	type vector struct {
		Name string        `json:"name"`
		SQL  string        `json:"sql"`
		Args []interface{} `json:"args"`
	}
	var got []vector
	for _, w := range want {
		found := false
		for _, raw := range oh.Host.TxOps {
			var batch struct {
				Ops []struct {
					SQL  string        `json:"sql"`
					Args []interface{} `json:"args"`
				} `json:"ops"`
			}
			if json.Unmarshal([]byte(raw), &batch) != nil {
				continue
			}
			for _, op := range batch.Ops {
				if !found && strings.Contains(op.SQL, w.has) && (w.arg == "" || bound(op.Args, w.arg)) {
					found = true
					got = append(got, vector{w.name, op.SQL, op.Args})
				}
			}
		}
		if !found {
			t.Fatalf("no %s read among %v", w.name, oh.Host.TxOps)
		}
	}
	// The open join requests an admin's page states: a second run, of
	// a caller who administers c1.
	administersWith(`[]`, `[]`)()
	oh.RunMain(t, main, `{"cursor":1,"device_id":"ios-new"}`)
	requests := false
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []struct {
				SQL  string        `json:"sql"`
				Args []interface{} `json:"args"`
			} `json:"ops"`
		}
		if json.Unmarshal([]byte(raw), &batch) != nil {
			continue
		}
		for _, op := range batch.Ops {
			if !requests && strings.Contains(op.SQL, "p.participant_id, p.conversation_id, p.user_id") {
				requests = true
				got = append(got, vector{"join requests", op.SQL, op.Args})
			}
		}
	}
	if !requests {
		t.Fatalf("no join requests read among %v", oh.Host.TxOps)
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "sync-backfill-snapshot-ops.json")
	if os.Getenv("WRITE_BACKFILL_SNAPSHOT_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	wantBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(wantBytes) != string(out)+"\n" {
		t.Fatal("the snapshot's tip reads (with or without marks), or its conversations, participants or settings reads changed: WRITE_BACKFILL_SNAPSHOT_VECTORS=1 go test -count=1 -run TestSnapshot_vectors .")
	}
}

// bound says whether `args` holds `v`.
func bound(args []interface{}, v string) bool {
	for _, a := range args {
		if a == v {
			return true
		}
	}
	return false
}
