//go:build !wasip1

// group-cards.fetch's read as a shared vector (tests/vectors/group-cards-fetch-ops.json),
// RUN against a real SQLite by tests/specs/group-cards-fetch-sql.test.ts: it returns the
// rows of current, accepted, visible members of the conversation among the ids
// bound, and nothing of anyone else. Regenerate after a deliberate change:
// WRITE_GROUP_CARDS_FETCH_VECTORS=1 go test -count=1 -run TestFetch_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestFetch_vectors(t *testing.T) {
	run(t, isMember, `[]`, `{"conversation_id":"g-1","user_ids":["a","b","c","d","e","me","stranger"]}`)
	read := readOf(t)
	var args []interface{}
	if err := json.Unmarshal([]byte(read.Args), &args); err != nil {
		t.Fatal(err)
	}
	out, err := json.MarshalIndent([]map[string]interface{}{{"kind": "query", "sql": read.Query, "args": args}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "group-cards-fetch-ops.json")
	if os.Getenv("WRITE_GROUP_CARDS_FETCH_VECTORS") == "1" {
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
		t.Fatal("group-cards.fetch's statement changed: WRITE_GROUP_CARDS_FETCH_VECTORS=1 go test -count=1 -run TestFetch_vectors .")
	}
}
