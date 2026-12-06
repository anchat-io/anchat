//go:build !wasip1

// block.group's commit as shared vectors (tests/vectors/block-group-ops.json),
// RUN against a real SQLite by tests/specs/block-ops-sql.test.ts: the leave's
// compare-and-set and everything riding it are executed, not only matched as
// text. Regenerate after a deliberate change:
// WRITE_BLOCK_OPS_VECTORS=1 go test -count=1 -run TestBlockGroup_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestBlockGroup_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	body := func(id, member string) string {
		return `{"change_id":"` + id + `","user_id":"V","conversation_id":"conv-1",` +
			`"blocked_at":"2026-10-08T10:00:00.000Z","base_seq":0,` + member + `}`
	}
	cases := []struct{ name, body string }{
		{"saw seq 4", body("GB1", `"member_seq":4`)},
		{"own row pending", body("GB2", `"member_pending":true`)},
		{"no row", body("GB3", `"member_pending":false`)},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-v"
		oh.Host.QueryResults = []string{`[{"user_id":"V","is_active":1}]`, oh.NoRecord,
			`[{"conversation_type":"GROUP","created_by":"X"}]`}
		oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
		oh.RunMain(t, main, c.body)
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(oh.Host.TxOps[1]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "block-group-ops.json")
	if os.Getenv("WRITE_BLOCK_OPS_VECTORS") == "1" {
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
		t.Fatal("block.group's statements changed: run tests/specs/block-ops-sql against the new ones — " +
			"WRITE_BLOCK_OPS_VECTORS=1 go test -count=1 -run TestBlockGroup_vectors .")
	}
}
