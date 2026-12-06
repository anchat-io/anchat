//go:build !wasip1

// The membership read group-state.fetch serves with the chain, as a shared
// vector (tests/vectors/group-state-fetch-ops.json), RUN against a real SQLite
// with db/schema.server.sql by tests/specs/group-state-fetch-sql.test.ts: who is
// served another person's join request is decided by this statement, so it is executed, not only matched as text.
// Regenerate after a deliberate change:
// WRITE_GROUP_STATE_FETCH_VECTORS=1 go test -count=1 -run TestFetch_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestFetch_vectors(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-me"
	oh.Host.QueryResults = []string{`[{"user_id":"me"}]`, `[{"c":1}]`, `[]`, `[]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{}, []interface{}{map[string]interface{}{"head_seq": -1}})}
	oh.RunMain(t, main, `{"conversation_id":"g1","after_seq":-1}`)

	type vector struct {
		Name string          `json:"name"`
		SQL  string          `json:"sql"`
		Args json.RawMessage `json:"args"`
	}
	var got []vector
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM conversation_participants p") {
			got = append(got, vector{"members", q.Query, json.RawMessage(q.Args)})
		}
	}
	if len(got) != 1 {
		t.Fatalf("one members read; got %v", oh.Host.Queries)
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "group-state-fetch-ops.json")
	if os.Getenv("WRITE_GROUP_STATE_FETCH_VECTORS") == "1" {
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
		t.Fatal("the members read changed: WRITE_GROUP_STATE_FETCH_VECTORS=1 go test -count=1 -run TestFetch_vectors .")
	}
}
