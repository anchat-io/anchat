//go:build !wasip1

// conversation.delete's commit as shared vectors
// (tests/vectors/conversation-delete-ops.json), RUN against a real SQLite with
// db/schema.server.sql by tests/specs/conversation-delete-sql.test.ts: the
// set-based cascade over a group's rooms is executed, not only matched as text. Regenerate after a deliberate change:
// WRITE_CONVERSATION_DELETE_VECTORS=1 go test -count=1 -run _vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestDelete_vectors(t *testing.T) {
	got := []sqlVector{
		{"user-1 deletes conv-1", commitOf(t, "wallet-1", deleteBody,
			[]string{caller, oh.NoRecord, ownGroup, members, oh.NothingOwed})},
	}
	writeOrCompare(t, got, "conversation-delete-ops.json", "WRITE_CONVERSATION_DELETE_VECTORS")
}

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

// vectorClock fixes the server's clock, so the statements are the same on
// every run.
const vectorClock = 1792742400000

// commitOf runs the function on `body` with `reads` answered in order and
// returns the statements of its commit — the transaction holding its record.
func commitOf(t *testing.T, jwt, body string, reads []string, batch ...string) json.RawMessage {
	t.Helper()
	oh.ResetHost()
	oh.Host.ClockMs = vectorClock
	oh.Host.CallerJWT = jwt
	oh.Host.QueryResults = reads
	oh.Host.BatchResults = batch
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, body)
	for _, raw := range oh.Host.TxOps {
		var tx struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &tx); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(tx.Ops), "INSERT INTO idempotency_log") {
			return tx.Ops
		}
	}
	t.Fatalf("no commit for %s", body)
	return nil
}

// writeOrCompare writes the vectors under `env`=1, and otherwise fails when
// the code no longer produces the ones the SQL spec runs.
func writeOrCompare(t *testing.T, got []sqlVector, file, env string) {
	t.Helper()
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", file)
	if os.Getenv(env) == "1" {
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
		t.Fatalf("the statements changed: run the SQL spec against the new ones — %s=1 go test -count=1 -run _vectors .", env)
	}
}
