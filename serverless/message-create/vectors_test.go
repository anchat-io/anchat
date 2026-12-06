//go:build !wasip1

// The exact statements a send commits, as shared vectors
// (tests/vectors/message-create-ops.json): this test fails when the code no
// longer produces them, and tests/specs/message-create-sql.test.ts RUNS them
// against a real SQLite with db/schema.server.sql — the copies owed to the
// members it selects, the push wake and the answer built from the row, a send
// sent twice, an id another message holds. Regenerate after a
// deliberate change:
// WRITE_MESSAGE_CREATE_VECTORS=1 go test -count=1 -run TestCreate_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

// vectorCommit runs `body` to its commit and returns the commit's statements.
func vectorCommit(t *testing.T, body string) json.RawMessage {
	t.Helper()
	sends()
	oh.Host.ClockMs = 1790000000000
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the vector's send did not commit: %s", out)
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
	return batch.Ops
}

func TestCreate_vectors(t *testing.T) {
	second := strings.Replace(strings.Replace(send, `"m-1"`, `"m-2"`, 1),
		"0123456789abcdef0123456789abcdef", "fedcba9876543210fedcba9876543210", 1)
	got := []sqlVector{
		{"send m-1", vectorCommit(t, send)},
		{"send m-1 with attachments", vectorCommit(t, withAttachments(twoFiles))},
		{"send m-2", vectorCommit(t, second)},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "message-create-ops.json")
	if os.Getenv("WRITE_MESSAGE_CREATE_VECTORS") == "1" {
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
		t.Fatal("the send's statements changed: run tests/specs/message-create-sql against the new ones — " +
			"WRITE_MESSAGE_CREATE_VECTORS=1 go test -count=1 -run TestCreate_vectors .")
	}
}
