//go:build !wasip1

// What a group's and a room's fields may hold: every
// field is bounded and typed before it is written, so no edit makes every
// member carry megabytes, and no string passes for a flag.
package oramahost

import (
	"strings"
	"testing"
)

func TestGroupFieldProblem_textIsBoundedInRunesOrBytes(t *testing.T) {
	// A person's text is counted in runes: 100 two-byte letters fit a name.
	if p := GroupFieldProblem("name", strings.Repeat("é", GroupNameMaxRunes)); p != "" {
		t.Fatalf("a name at its bound is written; got %q", p)
	}
	// MUTATION: no bound — one edit makes every member carry it.
	if p := GroupFieldProblem("name", strings.Repeat("a", GroupNameMaxRunes+1)); !strings.Contains(p, ReasonFieldTooLong) {
		t.Fatalf("a name past its bound is refused; got %q", p)
	}
	if p := GroupFieldProblem("settings", strings.Repeat("a", GroupSettingsMaxBytes+1)); !strings.Contains(p, ReasonFieldTooLong) {
		t.Fatalf("settings past its bound is refused; got %q", p)
	}
	if p := GroupFieldProblem("description", nil); p != "" {
		t.Fatalf("null clears a text column; got %q", p)
	}
	if p := GroupFieldProblem("name", 7.0); !strings.Contains(p, ReasonFieldType) {
		t.Fatalf("a number is no name; got %q", p)
	}
}

func TestGroupFieldProblem_aFlagIsABooleanOrZeroOrOneNeverAString(t *testing.T) {
	for _, flag := range []string{"screenshot_block_enabled", "member_list_hidden", "posting_admins_only"} {
		for _, ok := range []interface{}{true, false, 0.0, 1.0} {
			if p := GroupFieldProblem(flag, ok); p != "" {
				t.Fatalf("%s: %v is a flag; got %q", flag, ok, p)
			}
		}
		// MUTATION: a string accepted — SQLite stores "01" as 1, past a gate that
		// read it as text; a room's posting rule left out of the flags takes "1"
		// as text into a column only 0 or 1 may hold.
		for _, bad := range []interface{}{"01", "1", "1.0", "true", 2.0, nil} {
			if p := GroupFieldProblem(flag, bad); !strings.Contains(p, ReasonFieldType) {
				t.Fatalf("%s: %v is no flag; got %q", flag, bad, p)
			}
		}
	}
}

func TestGroupFieldProblem_aSortOrderIsABoundedWholeNumber(t *testing.T) {
	if p := GroupFieldProblem("sort_order", 3.0); p != "" {
		t.Fatalf("a position is written; got %q", p)
	}
	for _, bad := range []interface{}{1.5, float64(RoomSortOrderMax + 1), "3"} {
		if p := GroupFieldProblem("sort_order", bad); p == "" {
			t.Fatalf("%v is no position", bad)
		}
	}
}

// A public group holds up to 1024 accepted members, a
// private group's set 256 (members and invitees), a Free creator's group 5.
// tests/specs/group-member-limits.test.ts holds the client's mirror equal.
func TestGroupLimits_publicAndPrivateApart(t *testing.T) {
	if PublicGroupMaxMembers != 1024 || PrivateGroupMaxMembers != 256 || freeGroupMemberLimit != 5 {
		t.Fatalf("public %d, private %d, free %d", PublicGroupMaxMembers, PrivateGroupMaxMembers, freeGroupMemberLimit)
	}
	// MUTATION: the group log's set bound a number of its own again.
	if GlogMaxSetTokens != PrivateGroupMaxMembers {
		t.Fatalf("the private set is the group log's: %d", GlogMaxSetTokens)
	}
}

// The plan's cap and the group's ceiling are two facts: both in the guard,
// each refused by its own name and code, the plan's first.
func TestGroupSeats_bothTermsEachByName(t *testing.T) {
	s := SeatsOf("g1", "PREMIUM", OneSeat())
	guard := s.Cond()
	// MUTATION: the ceiling's term left out of the guard — a paid group without end.
	if strings.Count(guard.SQL, "+ (1) <= ?") != 2 || strings.Contains(guard.SQL, "max_participants") {
		t.Fatalf("the guard holds the plan's cap and the ceiling, never the row's own number: %s", guard.SQL)
	}
	ceilings := 0
	for _, a := range guard.Args {
		if a == PublicGroupMaxMembers {
			ceilings++
		}
	}
	if ceilings != 1 {
		t.Fatalf("the ceiling is bound once; args %v", guard.Args)
	}
	refusal := s.RefusalUnless(Refused("CONFLICT", "not_pending"))
	full := strings.Index(refusal.expr, "'"+ReasonGroupFull+"'")
	max := strings.Index(refusal.expr, "'"+ReasonGroupMaxMembers+"'")
	// MUTATION: one name for both — "upgrade" offered for a ceiling no plan lifts.
	if full < 0 || max < 0 || full > max || !strings.Contains(refusal.expr, "'CONFLICT', 'message', '"+ReasonGroupMaxMembers+"'") {
		t.Fatalf("the plan's refusal, then the ceiling's: %s", refusal.expr)
	}
}
