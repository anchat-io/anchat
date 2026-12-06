//go:build !wasip1

// A holder coming online learns which wants are waiting for it.
//
// A newcomer's want for a room's key was posted while
// the only holder was closed; the live signal was missed, and opening the
// holder answered nothing until the newcomer asked again.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func scriptHolder(pending string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-b"
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-owner"}]`, // the caller
		pending,                      // the waiting wants
	}
	oh.Host.BatchResults = []string{
		`{"results":[{"rows":[{"device_id":"iphone-b","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`,
	}
}

func TestWantsPending_namesTheConversationsWaitingOnThisHolder(t *testing.T) {
	scriptHolder(`[{"conversation_id":"room-1"},{"conversation_id":"group-1"}]`)

	out := oh.RunMain(t, main, `{"device_id":"iphone-b"}`)

	if !strings.Contains(out, `"conversation_ids":["room-1","group-1"]`) {
		t.Fatalf("the waiting conversations, as read; got %s", out)
	}
	read := oh.Host.Queries[len(oh.Host.Queries)-1]
	for _, must := range []string{
		"conversation_participants", "left_at IS NULL", "'ACCEPTED'",
		"w.requester_device_id != ?", "m.sender_id = ?", "w.requester_user_id = ?", "LIMIT ?",
		"rp.user_id = w.requester_user_id", "FROM revoked_devices rd",
		// MUTATION: the horizon dropped — a pruned want's conversation is named for ever.
		"w.created_at >= ?",
		// MUTATION: the share term not the shared rule — the holder is never told of a want a
		// share of a sender who no longer stands hides.
		"AND NOT " + oh.ShareHidesWantSQL,
	} {
		if !strings.Contains(read.Query, must) {
			t.Fatalf("the read must check %q; it was %s", must, read.Query)
		}
	}
	want := fmt.Sprintf(`["user-owner","iphone-b",%d,"user-owner","user-owner",50]`, oh.FakeNowMs()-wantHorizonMs)
	if read.Args != want {
		t.Fatalf("asked for this member, excluding this device's own wants; got %s", read.Args)
	}
}

func TestWantsPending_saysSoWhenTheWantsCannotBeRead(t *testing.T) {
	scriptHolder(``)

	out := oh.RunMain(t, main, `{"device_id":"iphone-b"}`)

	if !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("could not read is not nothing waiting; got %s", out)
	}
}

func TestWantsPending_refusesARemovedDevice(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-b"
	oh.Host.QueryResults = []string{`[{"user_id":"user-owner"}]`}
	oh.Host.BatchResults = []string{
		`{"results":[{"rows":[]},{"rows":[{"device_id":"iphone-b"}]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`,
	}

	out := oh.RunMain(t, main, `{"device_id":"iphone-b"}`)

	if !strings.Contains(out, `"DEVICE_REVOKED"`) {
		t.Fatalf("a removed device answers nobody; got %s", out)
	}
}

// The read, for tests/specs/archivekey-wants-sql to EXECUTE on a real SQLite (a share of a sender who no longer stands hides no want). Write again after a change:
// WRITE_ARCHIVEKEY_VECTORS=1 go test -run TestWantsPending_vector .
func TestWantsPending_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "pending", "kind": "query", "sql": pendingSQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "archivekey-wants-pending-ops.json")
	if os.Getenv("WRITE_ARCHIVEKEY_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the statements changed: WRITE_ARCHIVEKEY_VECTORS=1 go test -run TestWantsPending_vector .")
	}
}
