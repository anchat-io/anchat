//go:build !wasip1

// KeyAccess: the account itself without a read; anyone
// else only when the read says so; a failed read is not a refusal.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestKeyAccess_theAccountItselfNeedsNoRead(t *testing.T) {
	ResetHost()
	allowed, ok := KeyAccess("user-a", "user-a")
	if !allowed || !ok || len(Host.Queries) != 0 {
		t.Fatalf("own account: allowed=%v ok=%v queries=%d", allowed, ok, len(Host.Queries))
	}
}

func TestKeyAccess_anotherAccountIsWhatTheReadSays(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"c":1}]`, `[]`}
	if allowed, ok := KeyAccess("user-a", "user-b"); !allowed || !ok {
		t.Fatalf("a shared conversation: allowed=%v ok=%v", allowed, ok)
	}
	// MUTATION: answering true without the read lets any caller fetch.
	if allowed, ok := KeyAccess("user-a", "user-x"); allowed || !ok {
		t.Fatalf("no shared conversation: allowed=%v ok=%v", allowed, ok)
	}
	if Host.Queries[0].Query != keyAccessSQL || !strings.Contains(Host.Queries[0].Args, `"user-a","user-b"`) {
		t.Fatalf("the read, caller first; got %s %s", Host.Queries[0].Query, Host.Queries[0].Args)
	}
}

// The flag: KeyAccess fetches keys (flag 0), KeyAccessToVerify checks a name (flag 1).
func TestKeyAccessToVerify_readsTheSameStatementWithTheVerifyingFlag(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"c":1}]`, `[{"c":1}]`}
	if allowed, ok := KeyAccess("user-a", "user-b"); !allowed || !ok {
		t.Fatal("a shared conversation")
	}
	if allowed, ok := KeyAccessToVerify("user-a", "user-b"); !allowed || !ok {
		t.Fatal("a shared conversation, verifying")
	}
	// MUTATION: the same flag for both — verification would open to the asking party.
	if Host.Queries[0].Query != keyAccessSQL || !strings.HasSuffix(Host.Queries[0].Args, `,0]`) ||
		Host.Queries[1].Query != keyAccessSQL || !strings.HasSuffix(Host.Queries[1].Args, `,1]`) {
		t.Fatalf("flag 0 to fetch keys and 1 to verify; got %s %s", Host.Queries[0].Args, Host.Queries[1].Args)
	}
	// The account itself needs no read, either way.
	ResetHost()
	if allowed, ok := KeyAccessToVerify("u", "u"); !allowed || !ok || len(Host.Queries) != 0 {
		t.Fatal("own account")
	}
}

// A join request is seen by the group's admins alone: every relation statement's PENDING-target term carries
// RequestSeenOnlyByAdminsSQL (tests/specs/key-access-sql, related-users-sql and
// tier-changed-audience-sql execute them).
func TestRelations_aRequestIsSeenOnlyByTheAdmins(t *testing.T) {
	term := RequestSeenOnlyByAdminsSQL("me", "them")
	for name, sql := range map[string]string{
		"KeyAccess": keyAccessSQL, "KeyAccessAmong": keyAccessAmongSQL,
		"RelatedUsers": relatedUsersSQL, "TierChangedFeeds": tierChangedFeedsSQL,
	} {
		// MUTATION: the term dropped from one statement — a plain member reaches a requester there.
		if strings.Count(sql, term) != 1 {
			t.Fatalf("%s does not carry the requester term once", name)
		}
		if !strings.Contains(sql, "them.acceptance_status = 'PENDING' AND them.left_at IS NULL") {
			t.Fatalf("%s lost its PENDING-target term", name)
		}
	}
	for _, want := range []string{JoinRequestRowSQL("them"), "me.role IN ('OWNER', 'ADMIN')"} {
		if !strings.Contains(term, want) {
			t.Fatalf("the requester term lost %q", want)
		}
	}
}

// Both statements carry the join-requester term and the same PENDING-target
// term (tests/specs/key-access-sql executes them over every state).
func TestKeyAccess_bothStatementsCarryTheRequesterTerm(t *testing.T) {
	for name, sql := range map[string]string{"KeyAccess": keyAccessSQL, "KeyAccessAmong": keyAccessAmongSQL} {
		// MUTATION: a term dropped from one statement only.
		// MUTATION: a DM term or a person's block brought back.
		for _, gone := range []string{"user_blocks", "conversation_type"} {
			if strings.Contains(sql, gone) {
				t.Fatalf("%s names %q: the server holds no DM and no person's block", name, gone)
			}
		}
		for _, want := range []string{
			"me.requested_by = me.user_id",
			"them.role IN ('OWNER', 'ADMIN')",
		} {
			if !strings.Contains(sql, want) {
				t.Fatalf("%s lost %q", name, want)
			}
		}
	}
}

func TestKeyAccess_aFailedReadIsNotARefusal(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{``}
	if allowed, ok := KeyAccess("user-a", "user-b"); allowed || ok {
		t.Fatalf("a failed read must say so: allowed=%v ok=%v", allowed, ok)
	}
}

func TestAckIfNoKeyAccess_namesTheRefusalAndTheFailure(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[]`}
	out := captureAck(t, func() {
		if !AckIfNoKeyAccess("user-a", "user-x") {
			t.Fatal("refused, so it answered")
		}
	})
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"reason":"`+ReasonNoSharedConversation+`"`) ||
		!strings.Contains(out, `"retryable":false`) {
		t.Fatalf("want a named final refusal, got %s", out)
	}
	ResetHost()
	Host.QueryResults = []string{``}
	out = captureAck(t, func() { AckIfNoKeyAccess("user-a", "user-x") })
	// MUTATION: refusing on a failed read tells a lagging read "never".
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("a failed read is retryable STORAGE_ERROR, got %s", out)
	}
}

// The statement, for tests/specs/key-access-sql to EXECUTE on a real SQLite.
// WRITE_KEY_ACCESS_VECTOR=1 go test -run TestKeyAccess_vector .
func TestKeyAccess_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{{"kind": "query", "sql": keyAccessSQL}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "key-access-ops.json")
	if os.Getenv("WRITE_KEY_ACCESS_VECTOR") == "1" {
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
		t.Fatal("the key-access statement changed: WRITE_KEY_ACCESS_VECTOR=1 go test -run TestKeyAccess_vector .")
	}
}

func captureAck(t *testing.T, fn func()) string {
	t.Helper()
	return RunMain(t, fn, "")
}

// The term, for tests/specs/key-access-sql to EXECUTE in an upsert.
// WRITE_KEY_ACCESS_VECTOR=1 go test -run TestEverMemberKept_vector .
func TestEverMemberKept_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{{"kind": "term", "sql": EverMemberKeptSQL}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "ever-member-kept.json")
	if os.Getenv("WRITE_KEY_ACCESS_VECTOR") == "1" {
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
		t.Fatal("the ever_member term changed: WRITE_KEY_ACCESS_VECTOR=1 go test -run TestEverMemberKept_vector .")
	}
}
