//go:build !wasip1

// archivekey.wants answers only a participant, and says so by name when the
// caller is not one.
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const body = `{"conversation_id":"g-1"}`

func TestBug1231_notAParticipantIsRefusedByName(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[]`}

	out := oh.RunMain(t, main, body)

	// MUTATION: the refusal without details.reason — the client is left to
	// match the message's words.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"reason":"`+oh.ReasonNotAParticipant+`"`) {
		t.Fatalf("not a participant, by name; got %s", out)
	}
}

func TestBug1231_anUnreadableMembershipIsRetryable(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, ``}

	out := oh.RunMain(t, main, body)

	// MUTATION: oh.IsParticipant again — a failed read answers AUTH_FORBIDDEN.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("could-not-tell is retryable; got %s", out)
	}
}

// Wants were served oldest first to every holder, and a want for
// a key that does not exist is never answered, so never deleted: a member who
// filed a few hundred held the head of the list for ever. The read serves one
// device's turn at a time, inside the horizon, for requesters still members.
func TestWants_m12_servedOneDevicesTurnAtATimeInsideTheHorizonForMembers(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.ClockMs = 1760000000000
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`, `[{"c":1}]`, `[]`, `[]`}

	out := oh.RunMain(t, main, body)

	if !strings.Contains(out, `"wants":[]`) {
		t.Fatalf("answered; got %s", out)
	}
	last := oh.Host.Queries[len(oh.Host.Queries)-1]
	for _, must := range []string{
		// MUTATION: the PARTITION / ORDER BY turn put back to `ORDER BY
		// created_at ASC` — one account's flood is served before every other
		// want; or partitioned by device — one account takes five turns.
		"ROW_NUMBER() OVER (PARTITION BY w.requester_user_id",
		"ORDER BY turn ASC, created_at ASC",
		// MUTATION: the horizon dropped — a want nobody answers stays served.
		"AND w.created_at >= ?",
		// MUTATION: the requester's membership dropped — a member who left keeps
		// taking turns, and is handed keys.
		"p.user_id = w.requester_user_id",
		// MUTATION: the removed-device filter dropped — a revoked device's wants
		// keep their turn, and are answered.
		"FROM revoked_devices rd",
		// MUTATION: the share term not the shared rule — a share from a removed device, a member
		// who left or a vanished account hides the want for good.
		"AND NOT " + oh.ShareHidesWantSQL,
	} {
		if !strings.Contains(last.Query, must) {
			t.Fatalf("the wants read must hold %q; got %s", must, last.Query)
		}
	}
	if want := `["g-1",` + strconv.FormatInt(1760000000000-wantHorizonMs, 10) + `,100]`; last.Args != want {
		t.Fatalf("the conversation, the oldest created_at served, the limit; got %s want %s", last.Args, want)
	}
}

// The read, for tests/specs/archivekey-wants-sql to EXECUTE on a real SQLite (a share of a sender who no longer stands hides no want). Write again after a change:
// WRITE_ARCHIVEKEY_VECTORS=1 go test -run TestWants_vector .
func TestWants_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "wants of one conversation", "kind": "query", "sql": wantsHead + "?" + wantsTail},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "archivekey-wants-ops.json")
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
		t.Fatal("the statements changed: WRITE_ARCHIVEKEY_VECTORS=1 go test -run TestWants_vector .")
	}
}
