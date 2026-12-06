//go:build !wasip1

// Who may change a public group's membership on its chain.
//
// The guard MembershipChangeStands puts in a publish's commit, as shared
// vectors (tests/vectors/group-state-change-guard.json), RUN against a real
// SQLite by tests/specs/group-state-change-guard-sql.test.ts. Regenerate after a
// deliberate change:
// WRITE_GROUP_STATE_CHANGE_VECTORS=1 go test -count=1 -run TestGroupStateChange_vectors .
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func membersOf(ids ...string) []GroupStateMember {
	out := make([]GroupStateMember, len(ids))
	for i, id := range ids {
		out[i] = GroupStateMember{UserID: id}
	}
	return out
}

func TestGroupStateChangeOf_namesWhatTheLinkAddsAndDrops(t *testing.T) {
	prev := GroupStateFields{Members: membersOf("owner", "m1", "m2")}
	got := GroupStateChangeOf(GroupStateFields{Members: membersOf("owner", "m2", "new")}, &prev)
	// MUTATION: Dropped left unset — a link that drops every other member reads
	// as no change, and any member may record it.
	if !reflect.DeepEqual(got.Added, []string{"new"}) || !reflect.DeepEqual(got.Dropped, []string{"m1"}) || len(got.RoleMoves) != 0 {
		t.Fatalf("one added, one dropped; got %+v", got)
	}
	if ch := GroupStateChangeOf(GroupStateFields{Members: membersOf("m2", "owner", "m1")}, &prev); len(ch.Added)+len(ch.Dropped) != 0 {
		t.Fatalf("a rekey (the same members) changes nothing; got %+v", ch)
	}
	if ch := GroupStateChangeOf(GroupStateFields{Members: membersOf("owner", "m1")}, nil); !reflect.DeepEqual(ch.Added, []string{"owner", "m1"}) {
		t.Fatalf("a genesis adds every member; got %+v", ch)
	}
}

func TestGroupStateChange_vectors(t *testing.T) {
	type vector struct {
		Name string        `json:"name"`
		SQL  string        `json:"sql"`
		Args []interface{} `json:"args"`
	}
	cases := []struct {
		name, author string
		ch           GroupStateChange
	}{
		{"m1 drops m2", "m1", GroupStateChange{Dropped: []string{"m2"}}},
		{"m1 drops gone", "m1", GroupStateChange{Dropped: []string{"gone"}}},
		{"m1 drops asker", "m1", GroupStateChange{Dropped: []string{"asker"}}},
		{"m1 drops invitee", "m1", GroupStateChange{Dropped: []string{"invitee"}}},
		{"m1 adds invitee", "m1", GroupStateChange{Added: []string{"invitee"}}},
		{"admin adds invitee", "admin", GroupStateChange{Added: []string{"invitee"}}},
		{"admin adds stranger", "admin", GroupStateChange{Added: []string{"stranger"}}},
		{"admin adds invitee, drops gone", "admin",
			GroupStateChange{Added: []string{"invitee"}, Dropped: []string{"gone"}}},
		{"admin drops m2", "admin", GroupStateChange{Dropped: []string{"m2"}}},
		{"m1 rekeys", "m1", GroupStateChange{}},
		{"owner promotes m1 by a publish", "owner",
			GroupStateChange{RoleMoves: []RoleMove{{UserID: "m1", From: RoleMember, To: RoleAdmin}}}},
		{"admin crowns itself by a publish", "admin",
			GroupStateChange{Dropped: []string{"gone"}, RoleMoves: []RoleMove{{UserID: "admin", From: RoleAdmin, To: RoleOwner}}}},
		{"successor the rows crowned drops the gone owner", "owner",
			GroupStateChange{Dropped: []string{"gone"}, RoleMoves: []RoleMove{{UserID: "owner", From: RoleAdmin, To: RoleOwner}}}},
	}
	var got []vector
	for _, c := range cases {
		cond := MembershipChangeStands("g1", c.author, c.ch)
		got = append(got, vector{c.name, `SELECT (` + cond.SQL + `) AS ok`, cond.Args})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "group-state-change-guard.json")
	if os.Getenv("WRITE_GROUP_STATE_CHANGE_VECTORS") == "1" {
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
		t.Fatal("the membership-change guard changed: run tests/specs/group-state-change-guard-sql against the new one — " +
			"WRITE_GROUP_STATE_CHANGE_VECTORS=1 go test -count=1 -run TestGroupStateChange_vectors .")
	}
}

// A link carried by an op records that op and nothing else. Each case below is
// one the chain's rule ALLOWS — so only the op's own predicate refuses it.

// carriedRun runs `guard` on a link whose guard reads answer `head` and `accounts`.
func carriedRun(t *testing.T, head TestGroupLink, accounts []TestGroupAccount, guard func() bool) (bool, string) {
	ResetHost()
	Host.BatchResults = []string{GuardReads(&head, accounts...)}
	var ok bool
	ack := RunMain(t, func() { ok = guard() }, "")
	return ok, ack
}

func TestCarriedLink_aDepartureDropsExactlyTheLeaver(t *testing.T) {
	alice, bob, carol := NewTestGroupAccount("alice", 1), NewTestGroupAccount("bob", 2), NewTestGroupAccount("carol", 3)
	all := []TestGroupAccount{alice, bob, carol}
	head := SignTestGroupLink("g1", nil, alice, "2026-10-04T09:00:00.000Z", alice, bob.As(RoleAdmin), carol)
	leave := SignTestGroupLink("g1", &head, bob, "2026-10-04T10:00:00.000Z", alice, carol)
	removesCarol := SignTestGroupLink("g1", &head, bob, "2026-10-04T10:00:00.000Z", alice, bob)
	for name, c := range map[string]struct {
		link TestGroupLink
		ok   bool
	}{
		"bob leaves": {leave, true},
		// An admin's removal of carol, riding in bob's own departure.
		"bob's departure removes carol": {removesCarol, false},
	} {
		ok, ack := carriedRun(t, head, all, func() bool { return c.link.Link.GuardDeparture("g1", "bob") })
		// MUTATION: GuardDeparture's predicate returning true — a leaver's link
		// signs another member out of the chain.
		if ok != c.ok || (!ok && !strings.Contains(ack, LinkRefusedChangeNotAgreed)) {
			t.Fatalf("%s: ok=%v ack=%s", name, ok, ack)
		}
	}
}

func TestCarriedLink_anAdmissionOfSomeoneTheHeadListsAsAManagerIsRefusedByName(t *testing.T) {
	alice, bob, carol := NewTestGroupAccount("alice", 1), NewTestGroupAccount("bob", 2), NewTestGroupAccount("carol", 3)
	all := []TestGroupAccount{alice, bob, carol}
	// bob, an admin, left unsigned: the head still lists him as one.
	head := SignTestGroupLink("g1", nil, alice, "2026-10-04T09:00:00.000Z", alice, bob.As(RoleAdmin), carol)
	at := "2026-10-04T10:00:00.000Z"
	// The re-admission the client used to sign: the same members, bob kept an admin.
	readd := SignTestGroupLink("g1", &head, alice, at, alice, bob, carol)
	ok, ack := carriedRun(t, head, all, func() bool {
		_, ok := readd.Link.GuardAdmission("g1", "alice", []string{"bob"})
		return ok
	})
	// MUTATION: the listed role not asked — the rows say MEMBER and the chain ADMIN for good.
	if ok || !strings.Contains(ack, LinkRefusedReaddsManager) {
		t.Fatalf("a re-added admin is refused by name; ok=%v ack=%s", ok, ack)
	}
	// A plain member listed still is re-admitted as before: the same members.
	ok, ack = carriedRun(t, head, all, func() bool {
		_, ok := readd.Link.GuardAdmission("g1", "alice", []string{"carol"})
		return ok
	})
	if !ok {
		t.Fatalf("a listed member's re-admission stands; ack=%s", ack)
	}
}

func TestCarriedLink_anAdmissionAddsOnlyWhomItAdmits(t *testing.T) {
	alice, bob, carol, dan := NewTestGroupAccount("alice", 1), NewTestGroupAccount("bob", 2),
		NewTestGroupAccount("carol", 3), NewTestGroupAccount("dan", 4)
	head := SignTestGroupLink("g1", nil, alice, "2026-10-04T09:00:00.000Z", alice, bob)
	for name, c := range map[string]struct {
		link TestGroupLink
		ok   bool
	}{
		"carol admitted":       {SignTestGroupLink("g1", &head, alice, "2026-10-04T10:00:00.000Z", alice, bob, carol), true},
		"carol and dan listed": {SignTestGroupLink("g1", &head, alice, "2026-10-04T10:00:00.000Z", alice, bob, carol, dan), false},
	} {
		var ch GroupStateChange
		ok, ack := carriedRun(t, head, []TestGroupAccount{alice, bob, carol, dan}, func() bool {
			var ok bool
			ch, ok = c.link.Link.GuardAdmission("g1", "alice", []string{"carol"})
			return ok
		})
		// MUTATION: the added ⊆ admitted check removed.
		if ok != c.ok || (!ok && !strings.Contains(ack, LinkRefusedChangeNotAgreed)) {
			t.Fatalf("%s: ok=%v ack=%s", name, ok, ack)
		}
		// The change judged is handed to the commit, which holds the
		// ids it adds to the rows it writes. MUTATION: an empty change returned.
		if ok && (len(ch.Added) != 1 || ch.Added[0] != "carol") {
			t.Fatalf("%s: the change judged is returned; got %+v", name, ch)
		}
	}
}

func TestCarriedLink_aRoleChangeMovesExactlyItsTarget(t *testing.T) {
	alice, bob, carol, dan := NewTestGroupAccount("alice", 1), NewTestGroupAccount("bob", 2),
		NewTestGroupAccount("carol", 3), NewTestGroupAccount("dan", 4)
	all := []TestGroupAccount{alice, bob, carol, dan}
	head := SignTestGroupLink("g1", nil, alice, "2026-10-04T09:00:00.000Z", alice, bob, carol)
	at := "2026-10-04T10:00:00.000Z"
	for name, c := range map[string]struct {
		link TestGroupLink
		ok   bool
	}{
		"bob promoted":               {SignTestGroupLink("g1", &head, alice, at, alice, bob.As(RoleAdmin), carol), true},
		"carol promoted instead":     {SignTestGroupLink("g1", &head, alice, at, alice, bob, carol.As(RoleAdmin)), false},
		"bob and carol promoted":     {SignTestGroupLink("g1", &head, alice, at, alice, bob.As(RoleAdmin), carol.As(RoleAdmin)), false},
		"a rekey in the promotion":   {SignTestGroupLink("g1", &head, alice, at, alice, bob, carol), false},
		"dan admitted in its place":  {SignTestGroupLink("g1", &head, alice, at, alice, bob, carol, dan), false},
		"carol removed in its place": {SignTestGroupLink("g1", &head, alice, at, alice, bob), false},
	} {
		ok, ack := carriedRun(t, head, all, func() bool { return c.link.Link.GuardRoleChange("g1", "alice", "bob", RoleAdmin) })
		// MUTATION: the guard checks the class but not the op's target — another
		// member's promotion lands in the chain with no row moved beside it.
		if ok != c.ok || (!ok && !strings.Contains(ack, LinkRefusedChangeNotAgreed)) {
			t.Fatalf("%s: ok=%v ack=%s", name, ok, ack)
		}
	}
}

func TestCarriedLink_aHandoverCrownsTheSuccessorTheOpNames(t *testing.T) {
	alice, bob, carol := NewTestGroupAccount("alice", 1), NewTestGroupAccount("bob", 2), NewTestGroupAccount("carol", 3)
	all := []TestGroupAccount{alice, bob, carol}
	head := SignTestGroupLink("g1", nil, alice, "2026-10-04T09:00:00.000Z", alice, bob.As(RoleAdmin), carol.As(RoleAdmin))
	at := "2026-10-04T10:00:00.000Z"
	for name, c := range map[string]struct {
		link TestGroupLink
		ok   bool
	}{
		"bob crowned":           {SignTestGroupLink("g1", &head, alice, at, bob.As(RoleOwner), carol), true},
		"carol crowned instead": {SignTestGroupLink("g1", &head, alice, at, bob, carol.As(RoleOwner)), false},
		"a plain departure":     {SignTestGroupLink("g1", &head, alice, at, bob, carol), false},
	} {
		ok, ack := carriedRun(t, head, all, func() bool { return c.link.Link.GuardHandover("g1", "alice", "bob") })
		// MUTATION: the successor not compared — the link crowns an admin the transfer did not name.
		if ok != c.ok || (!ok && !(strings.Contains(ack, LinkRefusedChangeNotAgreed) || strings.Contains(ack, LinkRefusedOwnerCount))) {
			t.Fatalf("%s: ok=%v ack=%s", name, ok, ack)
		}
	}
}
