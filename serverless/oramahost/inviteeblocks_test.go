//go:build !wasip1

package oramahost

import (
	"reflect"
	"strings"
	"testing"
)

// The one predicate participant-add and conversation-create-group
// share for "this invitee may be invited". What the SQL does is executed in
// tests/specs/participant-add-sql.test.ts and
// tests/specs/conversation-create-group-sql.test.ts; this holds its shape —
// the invitee's own block of the group, and no person's block (those are
// the invitee's account record, judged on its device).
func TestInviteeNotBlockingGroup_bug784_namesTheInviteesBlockOfTheGroup(t *testing.T) {
	c := InviteeNotBlockingGroup("j.value", "g1")

	// MUTATION: the group block dropped — the invitee who blocked the group is invited.
	if !strings.Contains(c.SQL, "FROM group_blocks WHERE conversation_id = ? AND user_id = j.value") {
		t.Fatalf("the invitee's block of the group: %s", c.SQL)
	}
	// MUTATION: a person's block read again — a table the server no longer has.
	if strings.Contains(c.SQL, "user_blocks") {
		t.Fatalf("no person's block is the server's: %s", c.SQL)
	}
	if !reflect.DeepEqual(c.Args, []interface{}{"g1"}) || strings.Count(c.SQL, "?") != len(c.Args) {
		t.Fatalf("the group, bound once; got %v in %s", c.Args, c.SQL)
	}
}

func TestInviteeLists_bug784_takeTheArrayFirstAndEveryPlaceholderIsBound(t *testing.T) {
	for name, c := range map[string]Cond{
		"any":     AnyInviteeAdmitted(`["a"]`, "g1"),
		"every":   EveryInviteeAdmitted(`["a"]`, "g1"),
		"added":   AdmittedInviteesJSON(`["a"]`, "g1"),
		"skipped": SkippedInviteesCount(`["a"]`, "g1"),
	} {
		if !reflect.DeepEqual(c.Args, []interface{}{`["a"]`, "g1"}) || strings.Count(c.SQL, "?") != 2 {
			t.Fatalf("%s: the array, then the predicate's arg; got %v in %s", name, c.Args, c.SQL)
		}
	}
	// MUTATION: Any and Every swapped — a signed admission goes ahead with
	// whoever is left, or an unsigned one is refused for one blocked invitee.
	if strings.Contains(AnyInviteeAdmitted(`[]`, "g").SQL, "NOT EXISTS (SELECT 1 FROM json_each") ||
		!strings.Contains(EveryInviteeAdmitted(`[]`, "g").SQL, "NOT EXISTS (SELECT 1 FROM json_each") {
		t.Fatal("any is EXISTS an admitted invitee; every is NOT EXISTS a blocked one")
	}
}
