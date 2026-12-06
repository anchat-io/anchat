//go:build !wasip1

// group.takedown's commit as shared vectors (tests/vectors/group-takedown-ops.json),
// RUN against a real SQLite with db/schema.server.sql by
// tests/specs/group-takedown-sql.test.ts: the owner's delete,
// the notice to the accepted members and the owner, the held slug and the
// takedown's row read from the group before the delete clears them — executed,
// not only matched as text. Regenerate after a deliberate change:
// WRITE_GROUP_TAKEDOWN_VECTORS=1 go test -count=1 -run _vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestTakedown_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	takingDown(t, publicGroup, oh.TxAuto)
	var ops json.RawMessage
	for _, raw := range oh.Host.TxOps {
		var tx struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &tx); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(tx.Ops), "INSERT INTO idempotency_log") {
			ops = tx.Ops
		}
	}
	if ops == nil {
		t.Fatal("no commit")
	}
	out, err := json.MarshalIndent([]vector{{"the operator takes down conv-1", ops}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "group-takedown-ops.json")
	if os.Getenv("WRITE_GROUP_TAKEDOWN_VECTORS") == "1" {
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
		t.Fatal("group.takedown's statements changed: WRITE_GROUP_TAKEDOWN_VECTORS=1 go test -count=1 -run _vectors .")
	}
}
