//go:build !wasip1

// profile.escrow-fetch's read as a shared vector (tests/vectors/profile-escrow-fetch-ops.json),
// RUN against a real SQLite by tests/specs/profile-escrow-fetch-sql.test.ts. Regenerate after a deliberate change:
// WRITE_ESCROW_FETCH_VECTORS=1 go test -count=1 -run TestEscrowFetch_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestEscrowFetch_vectors(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{{"kind": "query", "sql": readSQL}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "profile-escrow-fetch-ops.json")
	if os.Getenv("WRITE_ESCROW_FETCH_VECTORS") == "1" {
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
		t.Fatal("profile.escrow-fetch's statement changed: WRITE_ESCROW_FETCH_VECTORS=1 go test -count=1 -run TestEscrowFetch_vectors .")
	}
}
