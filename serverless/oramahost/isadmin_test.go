//go:build !wasip1

// IsAdmin: OWNER or ADMIN of the conversation that
// GOVERNS the one asked about — the group for a room, the conversation itself
// otherwise — an ACCEPTED member of it, read from that row alone. The statement
// is EXECUTED on a real SQLite by
// tests/specs/is-admin-sql.test.ts (the vector below); these tests hold what the
// function does around it.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func isAdminStatement(t *testing.T) SQLCall {
	t.Helper()
	ResetHost()
	Host.QueryResults = []string{`[{"role":"ADMIN"}]`}
	if !IsAdmin("conv-1", "user-1") {
		t.Fatal("a row the read returns is an admin")
	}
	if len(Host.Queries) != 1 {
		t.Fatalf("one read; got %d", len(Host.Queries))
	}
	return Host.Queries[0]
}

func TestIsAdmin_readsTheRoleOfAnAcceptedMemberOnly(t *testing.T) {
	q := isAdminStatement(t)

	// MUTATION: the acceptance clause removed — a PENDING row (an invitation, or
	// a join request an evicted owner made) holds every admin right, including
	// approving its own request.
	if !strings.Contains(q.Query, "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") ||
		!strings.Contains(q.Query, "left_at IS NULL") {
		t.Fatalf("admin rights are read off a current, accepted row: %s", q.Query)
	}
	if q.Args != `["user-1","conv-1","conv-1"]` {
		t.Fatalf("the user, then the conversation twice; got %s", q.Args)
	}
}

// A member demoted in the group kept every admin right inside its
// rooms, because the room's own row — a role written when the row was — was read
// beside the group's. The governing conversation is the room's parent when it is
// a room, the conversation itself otherwise, and nothing else is read.
func TestIsAdmin_readsTheGoverningConversationsRowAlone(t *testing.T) {
	q := isAdminStatement(t)

	// MUTATION: the room's own row back in the read (`conversation_id IN (?, parent)`)
	// — a stale ADMIN on a room row is a right the group took away.
	if strings.Contains(q.Query, "conversation_id IN") {
		t.Fatalf("the room's own row grants nothing; got %s", q.Query)
	}
	if !strings.Contains(q.Query, "conversation_id = COALESCE(") ||
		!strings.Contains(q.Query, "(SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?)") {
		t.Fatalf("the conversation read is the room's parent, or the conversation itself: %s", q.Query)
	}
	if q.Query != IsAdminSQL {
		t.Fatalf("IsAdmin reads IsAdminSQL, which the functions' tests hold their reads to")
	}
}

func TestIsAdmin_noRowIsNoRight(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[]`}

	if IsAdmin("conv-1", "user-1") {
		t.Fatal("no row, no right")
	}
}

func TestIsAdmin_aReadThatFailedIsNoRight(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{``}

	if IsAdmin("conv-1", "user-1") {
		t.Fatal("a failed read grants nothing")
	}
}

// The statement, for tests/specs/is-admin-sql to EXECUTE on a real SQLite.
// WRITE_IS_ADMIN_VECTOR=1 go test -run TestIsAdmin_vector .
func TestIsAdmin_vector(t *testing.T) {
	q := isAdminStatement(t)
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"kind": "query", "sql": q.Query, "args": []string{"user-1", "conv-1", "conv-1"}},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "is-admin-ops.json")
	if os.Getenv("WRITE_IS_ADMIN_VECTOR") == "1" {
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
		t.Fatal("the IsAdmin statement changed: WRITE_IS_ADMIN_VECTOR=1 go test -run TestIsAdmin_vector .")
	}
}
