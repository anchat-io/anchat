//go:build !wasip1

// The server announces a change of tier to the accounts related to its
// owner. The audience is the reverse of RelatedUsers; the announcement carries
// the subject and no tier; a writer outside the client-write builder owes it in
// its own commit.
package oramahost

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTierChangedCopy_namesTheSubjectAndNoTier(t *testing.T) {
	c := TierChangedCopy("carol")
	data, _ := json.Marshal(c.Data)
	// MUTATION: a tier in the payload — a second answer to a question the
	// relation gate already answers, outliving a relation that ended.
	if string(data) != `{"user_id":"carol"}` || c.EventType != "user.tier_changed" || c.Kind != CopyEvent {
		t.Fatalf("copy: %s %s %s", c.Kind, c.EventType, data)
	}
	if c.IDs["user_id"] != "carol" || len(c.IDs) != 1 || c.Part != "carol" {
		t.Fatalf("ids %v part %q", c.IDs, c.Part)
	}
}

func TestTierChangedFeeds_bindTheSubjectToEveryPlaceTheStatementNamesIt(t *testing.T) {
	f := TierChangedFeeds("carol")
	if f.SQL != tierChangedFeedsSQL || strings.Count(f.SQL, "?") != len(f.Args) {
		t.Fatalf("%d placeholders for %d args", strings.Count(f.SQL, "?"), len(f.Args))
	}
	for _, a := range f.Args {
		// MUTATION: an argument bound to the wrong account announces someone else's tier.
		if a != "carol" {
			t.Fatalf("args %v", f.Args)
		}
	}
}

func TestTierChangedOps_oneOwedCopyPerSubject_thenTheEventsAreAppended(t *testing.T) {
	ops := TierChangedOps("tier.changed:k", "ann", "bob")
	// Two owed copies and the four statements that append them as events.
	if len(ops) != 2+len(AppendOwedEventsOps("k")) {
		t.Fatalf("%d statements", len(ops))
	}
	for i, subject := range []string{"ann", "bob"} {
		if !strings.Contains(ops[i].SQL, "INSERT INTO fanout_owed") || !strings.Contains(ops[i].SQL, tierChangedFeedsSQL) {
			t.Fatalf("op %d: %s", i, ops[i].SQL)
		}
		// The change key, the subject as the part, the type, the payload.
		args := fmt.Sprint(ops[i].Args)
		for _, want := range []string{"tier.changed:k", subject, "user.tier_changed", `{"user_id":"` + subject + `"}`} {
			if !strings.Contains(args, want) {
				t.Fatalf("op %d args %s lack %s", i, args, want)
			}
		}
	}
	// MUTATION: events not appended in this commit — the wakes would point at nothing.
	if !strings.Contains(ops[2].SQL, "INSERT INTO event_seq") {
		t.Fatalf("the events follow the copies: %s", ops[2].SQL)
	}
}

func TestDeliverOwedInline_whatIsLeftToTheSweepIsNotAnError(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NothingOwed}
	if err := DeliverOwedInline("tier.changed:k"); err != nil {
		t.Fatal(err)
	}
	ResetHost()
	Host.QueryResults = []string{``}
	// MUTATION: a failed read of what is owed reported as sent.
	if err := DeliverOwedInline("tier.changed:k"); err == nil {
		t.Fatal("an unreadable owed table is an error")
	}
}

// The reverse-relation statement, for tests/specs/tier-changed-audience-sql to
// EXECUTE beside RelatedUsers on a real SQLite.
// WRITE_TIER_CHANGED_VECTOR=1 go test -run TestTierChangedFeeds_vector .
func TestTierChangedFeeds_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{{"kind": "query", "sql": tierChangedFeedsSQL}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "tier-changed-feeds.json")
	if os.Getenv("WRITE_TIER_CHANGED_VECTOR") == "1" {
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
		t.Fatal("the audience statement changed: WRITE_TIER_CHANGED_VECTOR=1 go test -run TestTierChangedFeeds_vector .")
	}
}

// The announcement's commit statements and the "ended" predicate, for
// tests/specs/tier-changed-owed-sql to EXECUTE on a real SQLite.
// WRITE_TIER_CHANGED_VECTOR=1 go test -run TestTierChangedOps_vector .
func TestTierChangedOps_vector(t *testing.T) {
	ResetHost()
	Host.ClockMs = 1792742400000
	type entry struct {
		Name string `json:"name"`
		Ops  []DBOp `json:"ops,omitempty"`
		SQL  string `json:"sql,omitempty"`
	}
	out, err := json.MarshalIndent([]entry{
		{Name: "announce ann and bob under tier.changed:k", Ops: TierChangedOps("tier.changed:k", "ann", "bob")},
		{Name: "a row that has ended", SQL: SubscriptionEndedSQL},
		{Name: "a row that grants", SQL: SubscriptionGrantsSQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "tier-changed-ops.json")
	if os.Getenv("WRITE_TIER_CHANGED_VECTOR") == "1" {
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
		t.Fatal("the announcement's statements changed: WRITE_TIER_CHANGED_VECTOR=1 go test -run TestTierChangedOps_vector .")
	}
}
