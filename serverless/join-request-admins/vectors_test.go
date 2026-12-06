//go:build !wasip1

// join-request.admins's two reads as shared vectors
// (tests/vectors/join-request-admins-ops.json), RUN against a real SQLite by
// tests/specs/join-request-admins-sql.test.ts. Regenerate after a
// deliberate change: WRITE_JOIN_ADMINS_VECTORS=1 go test -count=1 -run TestJoinRequestAdmins_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestJoinRequestAdmins_vectors(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "pending", "kind": "query", "sql": pendingSQL},
		{"name": "admins", "kind": "query", "sql": oh.JoinRequestAdminsSQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "join-request-admins-ops.json")
	if os.Getenv("WRITE_JOIN_ADMINS_VECTORS") == "1" {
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
		t.Fatal("join-request.admins's statements changed: WRITE_JOIN_ADMINS_VECTORS=1 go test -count=1 -run TestJoinRequestAdmins_vectors .")
	}
}
