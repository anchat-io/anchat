//go:build !wasip1

// THE MAILBOX IS READ IN PAGES. It used to be read whole, so a
// mailbox someone filled made the fetch time out and the device never got its
// keys. Now at most oh.KeyMailboxPageRows rows an answer, behind a cursor; what
// the page statement selects is executed in tests/specs/archivekey-mailbox-sql.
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

func asMemberDevice(rows string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `[{"c":1}]`, rows}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[{"device_id":"ios-a","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`}
}

func page(n int) string {
	rows := make([]string, 0, n)
	for i := 1; i <= n; i++ {
		rows = append(rows, fmt.Sprintf(`{"row_id":%d,"share_id":"s-%d","key_id":"k","sender_user_id":"u","sealed_share":"A","created_at":5}`, 10+i, i))
	}
	return "[" + strings.Join(rows, ",") + "]"
}

func TestFetch_aFullPageNamesWhereTheNextBegins(t *testing.T) {
	asMemberDevice(page(oh.KeyMailboxPageRows))

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-a"}`)

	want := fmt.Sprintf(`"next_cursor":"5.%d"`, 10+oh.KeyMailboxPageRows)
	if !strings.Contains(out, want) {
		t.Fatalf("a full page says where the next begins (%s); got %.300s", want, out)
	}
	if strings.Contains(out, "row_id") {
		t.Fatal("the rowid is said only by the cursor")
	}
	read := oh.Host.Queries[len(oh.Host.Queries)-1]
	// MUTATION: the page read without its LIMIT — the whole mailbox at once.
	if read.Query != pageSQL || !strings.Contains(read.Query, "LIMIT ?") || !strings.HasSuffix(read.Args, fmt.Sprintf(`-1,-1,-1,%d]`, oh.KeyMailboxPageRows)) {
		t.Fatalf("the first page, bounded; got %s %s", read.Query, read.Args)
	}
}

func TestFetch_aShortPageIsTheEnd(t *testing.T) {
	asMemberDevice(page(2))

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-a","after":"5.3"}`)

	if !strings.Contains(out, `"next_cursor":null`) {
		t.Fatalf("a short page is the end; got %s", out)
	}
	if read := oh.Host.Queries[len(oh.Host.Queries)-1]; !strings.Contains(read.Args, `5,5,3,`) {
		t.Fatalf("the page after the cursor; got %s", read.Args)
	}
}

func TestFetch_refusesACursorItDidNotWrite(t *testing.T) {
	asMemberDevice(page(0))

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-a","after":"x"}`)

	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("an unreadable cursor is refused; got %s", out)
	}
}

func TestFetch_aJoinRequesterReadsNothing(t *testing.T) {
	asMemberDevice(page(1))
	oh.Host.QueryResults[1] = `[]`

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-a"}`)

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || strings.Contains(out, "shares") {
		t.Fatalf("no accepted member, nothing served; got %s", out)
	}
	// MUTATION: the membership read asks only left_at IS NULL — a requester passes.
	if read := oh.Host.Queries[1].Query; !strings.Contains(read, "ACCEPTED") {
		t.Fatalf("the membership read asks for an accepted member; got %s", read)
	}
}

// Write again after a change: WRITE_ARCHIVEKEY_FETCH_VECTORS=1 go test -run TestFetch_vector .
func TestFetch_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "page", "kind": "query", "sql": pageSQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "archivekey-fetch-shares-ops.json")
	if os.Getenv("WRITE_ARCHIVEKEY_FETCH_VECTORS") == "1" {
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
		t.Fatal("the statement changed: WRITE_ARCHIVEKEY_FETCH_VECTORS=1 go test -run TestFetch_vector .")
	}
}

// A device that still holds a group the server no longer
// counts it in reads WHY it was refused from the reason, never the words — and
// the reason is what makes it converge.
func TestBug1231_notAParticipantIsRefusedByName(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, `[]`}

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-a"}`)

	// MUTATION: the refusal without details.reason — the client is left to
	// match the message's words.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"reason":"`+oh.ReasonNotAParticipant+`"`) {
		t.Fatalf("not a participant, by name; got %s", out)
	}
}

// A membership that could not be read is not "not a member": read as
// one, the device would take a storage hiccup for its own removal.
func TestBug1231_anUnreadableMembershipIsRetryable(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, ``}

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"ios-a"}`)

	// MUTATION: oh.IsParticipant again — a failed read answers AUTH_FORBIDDEN.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("could-not-tell is retryable; got %s", out)
	}
}
