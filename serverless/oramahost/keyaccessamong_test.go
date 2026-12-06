//go:build !wasip1

// KeyAccessAmong: `profile.fetch`'s relation over a list is KeyAccess's,
// read once over a bound list. tests/specs/key-access-sql executes both
// statements over every row state and fails if they differ.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestKeyAccessAmong_keepsTheRelatedAndRepeatsNothing(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"u2"},{"user_id":"caller"}]`}
	related, ok := KeyAccessAmong("caller", []string{"u1", "u2", "u2", "", "caller"})
	if !ok || len(related) != 2 || !related["u2"] || !related["caller"] || related["u1"] {
		t.Fatalf("ok=%v related=%v", ok, related)
	}
	q := Host.Queries[0]
	if q.Query != keyAccessAmongSQL {
		t.Fatalf("the statement: %s", q.Query)
	}
	var args []string
	if err := json.Unmarshal([]byte(q.Args), &args); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the repeat and the empty id sent — the list is the distinct non-empty ids.
	if len(args) != 3 || args[0] != `["u1","u2","caller"]` || args[1] != "caller" || args[2] != "caller" {
		t.Fatalf("args %v", args)
	}
}

// A failed read is not "related to nobody": the caller must say so.
func TestKeyAccessAmong_aFailedReadIsNotRelatedToNobody(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{``}
	related, ok := KeyAccessAmong("caller", []string{"u1"})
	// MUTATION: reading a failed query as an empty one answers `no_access` to everyone.
	if ok || related != nil {
		t.Fatalf("ok=%v related=%v", ok, related)
	}
}

func TestKeyAccessAmong_noIdsReadNothing(t *testing.T) {
	ResetHost()
	related, ok := KeyAccessAmong("caller", []string{"", ""})
	if !ok || len(related) != 0 || len(Host.Queries) != 0 {
		t.Fatalf("ok=%v related=%v queries=%d", ok, related, len(Host.Queries))
	}
	// And the caller is its own relation, in the statement itself.
	if !strings.Contains(keyAccessAmongSQL, "WHERE cand.value = ?") {
		t.Fatal("the caller is related to itself")
	}
}

// The statement, for tests/specs/key-access-sql to EXECUTE on a real SQLite.
// WRITE_KEY_ACCESS_AMONG_VECTOR=1 go test -run TestKeyAccessAmong_vector .
func TestKeyAccessAmong_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{{"kind": "query", "sql": keyAccessAmongSQL}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "key-access-among-ops.json")
	if os.Getenv("WRITE_KEY_ACCESS_AMONG_VECTOR") == "1" {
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
		t.Fatal("the list relation statement changed: WRITE_KEY_ACCESS_AMONG_VECTOR=1 go test -run TestKeyAccessAmong_vector .")
	}
}
