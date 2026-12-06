//go:build !wasip1

// Who may ask about whom. The relation is read once, over a bound
// list; the ids outside it are counted and never answered.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRelatedUsers_bug1039_keepsTheRelatedAndCountsTheRest(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"u2"},{"user_id":"caller"}]`}
	// A repeat and an empty id are one id and none.
	related, dropped, ok := RelatedUsers("caller", []string{"u1", "u2", "u2", "", "caller", "u3"})
	if !ok {
		t.Fatal("the read worked")
	}
	// MUTATION: counting the repeat and the empty id reports 2 more dropped than were asked about.
	if strings.Join(related, ",") != "u2,caller" || dropped != 2 {
		t.Fatalf("related=%v dropped=%d; want [u2 caller] and 2 (u1, u3)", related, dropped)
	}
	q := Host.Queries[0]
	if q.Query != relatedUsersSQL {
		t.Fatalf("the statement: %s", q.Query)
	}
	// The list, then the caller in each place the statement names it.
	var args []string
	if err := json.Unmarshal([]byte(q.Args), &args); err != nil {
		t.Fatal(err)
	}
	if args[0] != `["u1","u2","caller","u3"]` || len(args) != 3 {
		t.Fatalf("args %v", args)
	}
	for _, a := range args[1:] {
		// MUTATION: a caller placed wrongly asks about someone else's relations.
		if a != "caller" {
			t.Fatalf("args %v", args)
		}
	}
}

func TestRelatedUsers_bug1039_aFailedReadIsNotRelatedToNobody(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{``}
	related, dropped, ok := RelatedUsers("caller", []string{"u1"})
	// MUTATION: reading a failed query as an empty one tells every id "dropped".
	if ok || related != nil || dropped != 0 {
		t.Fatalf("ok=%v related=%v dropped=%d", ok, related, dropped)
	}
}

func TestRelatedUsers_bug1039_noIdsAreAskedAboutNothing(t *testing.T) {
	ResetHost()
	related, dropped, ok := RelatedUsers("caller", []string{"", ""})
	if !ok || len(related) != 0 || dropped != 0 || len(Host.Queries) != 0 {
		t.Fatalf("ok=%v related=%v dropped=%d queries=%d", ok, related, dropped, len(Host.Queries))
	}
}

// The statement, for tests/specs/related-users-sql to EXECUTE on a real SQLite.
// WRITE_RELATED_USERS_VECTOR=1 go test -run TestRelatedUsers_vector .
func TestRelatedUsers_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{{"kind": "query", "sql": relatedUsersSQL}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "related-users-ops.json")
	if os.Getenv("WRITE_RELATED_USERS_VECTOR") == "1" {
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
		t.Fatal("the relation statement changed: WRITE_RELATED_USERS_VECTOR=1 go test -run TestRelatedUsers_vector .")
	}
}
