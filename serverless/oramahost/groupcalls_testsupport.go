//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Test support for the group call functions (on anonymous
// seats): their commits are shared vectors, which
// tests/specs/group-calls-sql.test.ts EXECUTES on a real SQLite with
// db/schema.server.sql.

// GroupCallVector is one named commit (or read) of a vector file.
type GroupCallVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

// LastTxOps is the statements of the last transaction the function sent.
func LastTxOps(t *testing.T) json.RawMessage {
	t.Helper()
	if len(Host.TxOps) == 0 {
		t.Fatal("no transaction was sent")
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(Host.TxOps[len(Host.TxOps)-1]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

// CheckVectors writes `vectors` to tests/vectors/<file> when the env variable
// `env` is "1", and otherwise fails when the file no longer holds them: the
// executed spec runs what the code sends, never an old copy of it.
func CheckVectors(t *testing.T, file, env string, vectors []GroupCallVector) {
	t.Helper()
	out, err := json.MarshalIndent(vectors, "", "  ")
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
		t.Fatalf("%s changed: run tests/specs/group-calls-sql against it — %s=1 go test -count=1 -run Vectors .", file, env)
	}
}

// SeatTxResult is what the host answers for seat commit `c`: every statement
// committed, the verdict read as `verdict`, the call as `call` (a JSON object,
// "" for no row), its seats as `seats` (a JSON array) and, for a create, the
// escalation's winner (a call id, "" for none).
func SeatTxResult(c *SeatCommit, verdict, call, seats, winner string) string {
	results := make([]string, len(c.Ops))
	for i := range results {
		results[i] = `{"rows_affected":1}`
	}
	v, _ := json.Marshal(verdict)
	results[c.verdict] = `{"rows":[{"verdict":` + string(v) + `}]}`
	if call == "" {
		results[c.call] = `{"rows":[]}`
	} else {
		results[c.call] = `{"rows":[` + call + `]}`
	}
	if seats == "" {
		seats = "[]"
	}
	results[c.seats] = `{"rows":` + seats + `}`
	if c.winner >= 0 {
		if winner == "" {
			results[c.winner] = `{"rows":[]}`
		} else {
			results[c.winner] = `{"rows":[{"winner":"` + winner + `"}]}`
		}
	}
	return `{"committed":true,"results":[` + strings.Join(results, ",") + `]}`
}

// SeatOpsJSON is the statements of `c` as the host receives them.
func SeatOpsJSON(t *testing.T, c *SeatCommit) json.RawMessage {
	t.Helper()
	out, err := json.Marshal(c.Ops)
	if err != nil {
		t.Fatal(err)
	}
	return out
}
