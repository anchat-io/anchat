//go:build !wasip1

// The participant snapshot's read as a shared vector
// (tests/vectors/participants-snapshot-ops.json), RUN against a real SQLite with
// db/schema.server.sql by tests/specs/participants-snapshot-sql.test.ts: who is
// served another person's join request is decided by this statement,
// so it is executed, not only matched as text. Regenerate after a deliberate
// change: WRITE_PARTICIPANTS_SNAPSHOT_VECTORS=1 go test -count=1 -run TestSnapshot_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSnapshot_vectors(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-me"
	oh.Host.QueryResults = []string{`[{"user_id":"me"}]`, `[{"c":1}]`}
	oh.Host.BatchResults = []string{oh.BatchOf(
		[]map[string]interface{}{},
		[]map[string]interface{}{},
	)}
	oh.RunMain(t, main, body)

	type vector struct {
		Name string        `json:"name"`
		SQL  string        `json:"sql"`
		Args []interface{} `json:"args"`
	}
	var got []vector
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []oh.TxOp `json:"ops"`
		}
		if json.Unmarshal([]byte(raw), &batch) != nil {
			continue
		}
		for _, op := range batch.Ops {
			if strings.Contains(op.SQL, "FROM conversation_participants p") {
				got = append(got, vector{"participants", op.SQL, op.Args})
			}
		}
	}
	if len(got) != 1 {
		t.Fatalf("one participants read; got %v", oh.Host.TxOps)
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "participants-snapshot-ops.json")
	if os.Getenv("WRITE_PARTICIPANTS_SNAPSHOT_VECTORS") == "1" {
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
		t.Fatal("the snapshot's participants read changed: WRITE_PARTICIPANTS_SNAPSHOT_VECTORS=1 go test -count=1 -run TestSnapshot_vectors .")
	}
}
