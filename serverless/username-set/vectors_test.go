//go:build !wasip1

// username.set's statements as shared vectors (tests/vectors/username-set-ops.json),
// RUN against a real SQLite by tests/specs/username-set-sql.test.ts: the check for a taken tag, and the commit that replaces it under the
// unique index. Regenerate after a deliberate change:
// WRITE_USERNAME_SET_VECTORS=1 go test -count=1 -run TestSet_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSet_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	var got []vector
	script(premium, `[]`)
	oh.RunMain(t, main, rename("Maria_V"))
	var check oh.SQLCall
	for _, q := range oh.Host.Queries {
		if q.Query == takenSQL {
			check = q
		}
	}
	var args []interface{}
	if err := json.Unmarshal([]byte(check.Args), &args); err != nil {
		t.Fatal(err)
	}
	checkOps, _ := json.Marshal([]map[string]interface{}{{"kind": "query", "sql": check.Query, "args": args}})
	got = append(got, vector{"the check for a taken tag", checkOps})

	writes := oh.WriteTxs(t)
	if len(writes) != 1 {
		t.Fatalf("one commit, got %d", len(writes))
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(writes[0]), &batch); err != nil {
		t.Fatal(err)
	}
	got = append(got, vector{"the rename", batch.Ops})

	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "username-set-ops.json")
	if os.Getenv("WRITE_USERNAME_SET_VECTORS") == "1" {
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
		t.Fatal("username.set's statements changed: WRITE_USERNAME_SET_VECTORS=1 go test -count=1 -run TestSet_vectors .")
	}
}
