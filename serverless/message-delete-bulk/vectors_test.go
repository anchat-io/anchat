//go:build !wasip1

// The exact statements a bulk deletion commits, as shared vectors
// (tests/vectors/message-delete-bulk-ops.json): this test fails when the code
// no longer produces them, and tests/specs/message-delete-bulk-sql.test.ts
// RUNS them against a real SQLite with db/schema.server.sql — the rows it
// stamps, the event naming them, each member's own subset, the guard, a
// deletion sent twice. Regenerate after a deliberate change:
// WRITE_MESSAGE_DELETE_BULK_VECTORS=1 go test -count=1 -run TestBulkDelete_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

func vectorCommit(t *testing.T, body string) json.RawMessage {
	t.Helper()
	deletes()
	oh.Host.ClockMs = 1790000000000
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the vector's deletion did not commit: %s", out)
	}
	writes := oh.WriteTxs(t)
	if len(writes) != 1 {
		t.Fatalf("one commit; got %d", len(writes))
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(writes[0]), &batch); err != nil {
		t.Fatal(err)
	}
	// The erase kick's nonce is random by design: written as a placeholder so the
	// vectors do not move with it.
	return json.RawMessage(kickNonce.ReplaceAll(batch.Ops, []byte(`{\"k\":\"<nonce>\"}`)))
}

// kickNonce is the erase kick's payload as it sits, escaped, in a commit's ops.
var kickNonce = regexp.MustCompile(`\{\\"k\\":\\"[0-9a-f]{16}\\"\}`)

func TestBulkDelete_vectors(t *testing.T) {
	// The read above found m1 and m2 deletable and m3 gone; both accepted
	// members are told of both.
	got := []sqlVector{{"delete m1 m2", vectorCommit(t, bulk)}}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "message-delete-bulk-ops.json")
	if os.Getenv("WRITE_MESSAGE_DELETE_BULK_VECTORS") == "1" {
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
		t.Fatal("the deletion's statements changed: run tests/specs/message-delete-bulk-sql against the new ones — " +
			"WRITE_MESSAGE_DELETE_BULK_VECTORS=1 go test -count=1 -run TestBulkDelete_vectors .")
	}
}
