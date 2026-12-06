//go:build !wasip1

// account-record.put's and .delete's commits as shared vectors
// (tests/vectors/account-records-ops.json), RUN against a real SQLite by
// tests/specs/account-records-sql.test.ts. The delete's are written by
// account-record-delete's own vectors_test (account-record-delete-ops.json).
// Regenerate: WRITE_ACCOUNT_RECORDS_VECTORS=1 go test -count=1 -run TestPut_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func commitOf(t *testing.T, body string) json.RawMessage {
	t.Helper()
	asDevice()
	oh.RunMain(t, main, body)
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[len(oh.Host.TxOps)-1]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

func TestPut_vectors(t *testing.T) {
	got := []map[string]interface{}{
		{"name": "create v1", "ops": commitOf(t, put(0, small))},
		{"name": "replace v1", "ops": commitOf(t, put(1, small))},
		{"name": "replace v3", "ops": commitOf(t, put(3, small))},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "account-record-put-ops.json")
	if os.Getenv("WRITE_ACCOUNT_RECORDS_VECTORS") == "1" {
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
		t.Fatal("the put's statements changed: WRITE_ACCOUNT_RECORDS_VECTORS=1 go test -count=1 -run TestPut_vectors .")
	}
}
