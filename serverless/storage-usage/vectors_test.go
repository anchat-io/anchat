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
	asCaller(reads("0", "0", "null", "120", "300")...)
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
	// A group's photo is the group's: no "Free up space" releases it, so the
	// storage shown never counts it.
	// MUTATION: the group photos' sum added back to the used bytes.
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "avatar_files") {
			t.Fatalf("storage.usage reads no group photo: %s", q.Query)
		}
	}
	got := []vector{
		{"used", read("SUM(ma.file_size", "clearing_key")},
		{"releasing", read("ma.clearing_key IS NOT NULL", "")},
		{"claimed", read("SUM(size_bytes), 0) FROM file_claims", "released_min IS NOT NULL")},
		{"releasing queued", read("file_erasures", "")},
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
