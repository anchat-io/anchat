//go:build !wasip1

// users.reconcile's tombstone read as a shared vector
// (tests/vectors/users-reconcile-ops.json), RUN against a real SQLite by
// tests/specs/related-users-sql.test.ts. Regenerate after a
// deliberate change:
// WRITE_RECONCILE_VECTORS=1 go test -count=1 -run TestReconcile_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestReconcile_vectors(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"caller"}]`, `[{"user_id":"peer"}]`, `[]`}
	oh.RunMain(t, main, `{"user_ids":["peer"]}`)
	last := oh.Host.Queries[len(oh.Host.Queries)-1]
	var args []interface{}
	if err := json.Unmarshal([]byte(last.Args), &args); err != nil {
		t.Fatal(err)
	}
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"kind": "query", "sql": last.Query, "args": args},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "users-reconcile-ops.json")
	if os.Getenv("WRITE_RECONCILE_VECTORS") == "1" {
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
		t.Fatal("users.reconcile's statement changed: WRITE_RECONCILE_VECTORS=1 go test -count=1 -run TestReconcile_vectors .")
	}
}
