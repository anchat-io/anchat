//go:build !wasip1

// storage.usage's reads as shared vectors (tests/vectors/storage-usage-ops.json),
// RUN against a real SQLite by tests/specs/storage-usage-sql.test.ts. Regenerate
// after a deliberate change:
// WRITE_STORAGE_USAGE_VECTORS=1 go test -count=1 -run TestUsage_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestUsage_vectors(t *testing.T) {
	type op struct {
		Kind string          `json:"kind"`
		SQL  string          `json:"sql"`
		Args json.RawMessage `json:"args"`
	}
	type vector struct {
		Name string `json:"name"`
		Ops  []op   `json:"ops"`
	}
	asCaller(`{"rows":[{"s":0}]}`, `{"rows":[{"released":0,"releasing":0}]}`, `{"rows":[{"s":300}]}`, `{"rows":[{"s":120}]}`)
	oh.RunMain(t, main, ``)
	// The read of the sum that holds `has` and not `hasNot`.
	read := func(has, hasNot string) []op {
		for _, q := range oh.Host.Queries {
			if strings.Contains(q.Query, has) && (hasNot == "" || !strings.Contains(q.Query, hasNot)) {
				return []op{{"query", q.Query, json.RawMessage(q.Args)}}
			}
		}
		t.Fatalf("no read holding %q; queries %v", has, oh.Host.Queries)
		return nil
	}
	got := []vector{
		{"used", read("SUM(ma.file_size", "clearing_key")},
		{"releasing", read("ma.clearing_key IS NOT NULL", "")},
		{"claimed", read("FROM file_claims fc", "released_min IS NOT NULL")},
		{"claims released", read("fc.released_min IS NOT NULL", "")},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "storage-usage-ops.json")
	if os.Getenv("WRITE_STORAGE_USAGE_VECTORS") == "1" {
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
		t.Fatal("storage.usage's reads changed: run tests/specs/storage-usage-sql against the new ones — " +
			"WRITE_STORAGE_USAGE_VECTORS=1 go test -count=1 -run TestUsage_vectors .")
	}
}
