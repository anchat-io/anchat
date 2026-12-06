//go:build !wasip1

// archivekey.links' read as a shared vector (tests/vectors/archivekey-links-ops.json),
// RUN against a real SQLite by tests/specs/archivekey-links-sql.test.ts: it returns
// the links of one conversation sealed under the keys bound and filed after the
// place bound, in the order filed, up to its bound, and nothing of any other
// conversation or key. Regenerate after a
// deliberate change:
// WRITE_ARCHIVEKEY_LINKS_VECTORS=1 go test -count=1 -run TestLinks_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestLinks_vectors(t *testing.T) {
	run(t, isMember, `[]`, ask(keyC, keyB))
	read := readOf(t)
	var args []interface{}
	if err := json.Unmarshal([]byte(read.Args), &args); err != nil {
		t.Fatal(err)
	}
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"kind": "query", "name": "the links", "sql": read.Query, "args": args},
		// The gate's own read, so the spec runs the membership the function asks.
		{"kind": "query", "name": "the gate", "sql": oh.ParticipationSQL, "args": []interface{}{"g-1", "me"}},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "archivekey-links-ops.json")
	if os.Getenv("WRITE_ARCHIVEKEY_LINKS_VECTORS") == "1" {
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
		t.Fatal("archivekey.links' statement changed: WRITE_ARCHIVEKEY_LINKS_VECTORS=1 go test -count=1 -run TestLinks_vectors .")
	}
}
