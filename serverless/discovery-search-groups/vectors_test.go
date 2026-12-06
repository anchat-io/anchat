//go:build !wasip1

// The search as a shared vector (tests/vectors/discovery-search-groups-ops.json),
// RUN against a real SQLite with db/schema.server.sql by
// tests/specs/discovery-search-groups-sql.test.ts: what a non-member is shown,
// and that the person's text is matched as text, are decided by this statement. Regenerate after a deliberate change:
// WRITE_DISCOVERY_SEARCH_GROUPS_VECTORS=1 go test -count=1 -run TestSearch_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSearch_vectors(t *testing.T) {
	type vector struct {
		Name string        `json:"name"`
		SQL  string        `json:"sql"`
		Args []interface{} `json:"args"`
	}
	var got []vector
	for _, c := range []struct{ name, query string }{
		{"search 100%", "100%"},
		{"search _", "_"},
		{"search whales", "whales"},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-me"
		oh.Host.QueryResults = []string{`[{"user_id":"me"}]`}
		oh.Host.BatchResults = []string{`{"results":[{"rows":[],"error":""}]}`}
		body, _ := json.Marshal(map[string]interface{}{"query": c.query, "limit": 10})
		oh.RunMain(t, main, string(body))
		var batch struct {
			Ops []oh.TxOp `json:"ops"`
		}
		if len(oh.Host.TxOps) != 1 || json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch) != nil || len(batch.Ops) != 1 {
			t.Fatalf("%s: one search; got %v", c.name, oh.Host.TxOps)
		}
		got = append(got, vector{c.name, batch.Ops[0].SQL, batch.Ops[0].Args})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "discovery-search-groups-ops.json")
	if os.Getenv("WRITE_DISCOVERY_SEARCH_GROUPS_VECTORS") == "1" {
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
		t.Fatal("the search changed: WRITE_DISCOVERY_SEARCH_GROUPS_VECTORS=1 go test -count=1 -run TestSearch_vectors .")
	}
}
