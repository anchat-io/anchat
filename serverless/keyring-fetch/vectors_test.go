//go:build !wasip1

// keyring.fetch's read as a shared vector (tests/vectors/keyring-fetch-ops.json),
// RUN against a real SQLite by tests/specs/keyring-fetch-sql.test.ts. Regenerate after a deliberate change:
// WRITE_KEYRING_FETCH_VECTORS=1 go test -count=1 -run TestKeyringFetch_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestKeyringFetch_vectors(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{{"kind": "query", "sql": readSQL}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "keyring-fetch-ops.json")
	if os.Getenv("WRITE_KEYRING_FETCH_VECTORS") == "1" {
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
		t.Fatal("keyring.fetch's statement changed: WRITE_KEYRING_FETCH_VECTORS=1 go test -count=1 -run TestKeyringFetch_vectors .")
	}
}
