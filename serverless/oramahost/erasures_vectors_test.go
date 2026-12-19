//go:build !wasip1

// The erase queue's statements as shared vectors
// (tests/vectors/storage-erase-ops.json), RUN against a real SQLite by
// tests/specs/storage-erase-sql.test.ts: a lane's lease of a batch, the drop of
// the files still held, the record of a batch's outcomes, a failure's wait, and
// what storage.usage counts as being released. Regenerate after a deliberate change:
// WRITE_STORAGE_ERASE_VECTORS=1 go test -count=1 -run TestErasures_vectors .
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestErasures_vectors(t *testing.T) {
	type op struct {
		Kind string        `json:"kind"`
		SQL  string        `json:"sql"`
		Args []interface{} `json:"args"`
	}
	type vector struct {
		Name string `json:"name"`
		Ops  []op   `json:"ops"`
	}
	of := func(ops []DBOp) []op {
		out := make([]op, len(ops))
		for i, o := range ops {
			out[i] = op{"exec", o.SQL, o.Args}
		}
		return out
	}
	got := []vector{
		{"lease", []op{{"exec", leaseBatchSQL, []interface{}{"tok-1", 32000}}}},
		{"kept", of(keptBatchOps("tok-1"))},
		{"batch", []op{{"query", batchSQL, []interface{}{"tok-1"}}}},
		{"record", of(recordBatchOps("tok-1", []string{"f1", "f2"}, []string{"f3"}, false))},
		{"record routine", of(recordBatchOps("tok-1", []string{"f1", "f2"}, nil, true))},
		{"record none erased", of(recordBatchOps("tok-1", nil, nil, false))},
		{"queue routine", of([]DBOp{QueueErasuresOp(false, `SELECT ? AS file_id`, "f1")})},
		{"queue privacy", of([]DBOp{QueueErasuresOp(true, `SELECT ? AS file_id`, "f1")})},
		{"failed", []op{{"exec", failedBatchSQL, []interface{}{"tok-1"}}}},
		{"given back", []op{{"exec", givenBackSQL, []interface{}{"tok-1"}}}},
		{"load", []op{{"query", eraseLoadSQL, nil}}},
		{"releasing queued", []op{{"query", releasingQueuedSQL, []interface{}{"user-1", "user-1", "user-1"}}}},
		{"releasing marked", []op{{"query", releasingMarkedSQL, []interface{}{"user-1"}}}},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "storage-erase-ops.json")
	if os.Getenv("WRITE_STORAGE_ERASE_VECTORS") == "1" {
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
		t.Fatal("the erase queue's statements changed: run tests/specs/storage-erase-sql against the new ones — " +
			"WRITE_STORAGE_ERASE_VECTORS=1 go test -count=1 -run TestErasures_vectors .")
	}
}
