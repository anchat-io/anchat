//go:build !wasip1

// profile.fetch's read as a shared vector (tests/vectors/profile-fetch-ops.json),
// RUN against a real SQLite by tests/specs/profile-fetch-sql.test.ts: it returns the ciphertexts of the bound ids, and nothing of any other
// account. Regenerate after a deliberate change:
// WRITE_PROFILE_FETCH_VECTORS=1 go test -count=1 -run TestFetch_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestFetch_vectors(t *testing.T) {
	run(t, `[{"user_id":"a"},{"user_id":"b"}]`, `[]`, `{"user_ids":["a","b","stranger"]}`)
	var read oh.SQLCall
	for _, q := range oh.Host.Queries {
		if q.Query == readSQL {
			read = q
		}
	}
	if read.Query == "" {
		t.Fatal("the function never read the profiles")
	}
	var args []interface{}
	if err := json.Unmarshal([]byte(read.Args), &args); err != nil {
		t.Fatal(err)
	}
	out, err := json.MarshalIndent([]map[string]interface{}{{"kind": "query", "sql": read.Query, "args": args}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "profile-fetch-ops.json")
	if os.Getenv("WRITE_PROFILE_FETCH_VECTORS") == "1" {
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
		t.Fatal("profile.fetch's statement changed: WRITE_PROFILE_FETCH_VECTORS=1 go test -count=1 -run TestFetch_vectors .")
	}
}
