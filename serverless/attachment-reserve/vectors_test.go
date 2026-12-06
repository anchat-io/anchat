//go:build !wasip1

// attachment.reserve's commit as shared vectors
// (tests/vectors/attachment-reserve-ops.json), RUN against a real SQLite by
// tests/specs/attachment-reserve-sql.test.ts: the quota held in the commit
// (pinned bytes and the caller's other live reservations), a refresh that is
// the holder's only, and the prune of expired rows.
// Regenerate after a deliberate change:
// WRITE_ATTACHMENT_RESERVE_VECTORS=1 go test -count=1 -run TestReserve_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestReserve_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	cases := []struct {
		name, id string
		size     int64
	}{
		{"U reserves att-x, 10 bytes", "att-x", 10},
		{"U reserves att-x, 25 MiB", "att-x", 25 * mb},
		{"U reserves att-y, 25 MiB", "att-y", 25 * mb},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-u"
		oh.Host.ClockMs = 1792764000000
		oh.Host.QueryResults = []string{`[{"user_id":"U","is_active":1}]`, `{"rows":[]}`,
			`{"rows":[{"holder":"","reserved":0}]}`, `{"rows":[]}`, `{"rows":[]}`, `{"rows":[{"s":0}]}`}
		oh.Host.TxResults = []string{oh.TxAuto}
		oh.RunMain(t, main,
			`{"attachment_id":"`+c.id+`","sealed_bytes":`+itoa(oh.SealedFileBytes(c.size))+`}`)
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if len(oh.Host.TxOps) != 1 {
			t.Fatalf("%s: one commit, got %d", c.name, len(oh.Host.TxOps))
		}
		if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "attachment-reserve-ops.json")
	if os.Getenv("WRITE_ATTACHMENT_RESERVE_VECTORS") == "1" {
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
		t.Fatal("attachment.reserve's statements changed: run tests/specs/attachment-reserve-sql against the new ones — " +
			"WRITE_ATTACHMENT_RESERVE_VECTORS=1 go test -count=1 -run TestReserve_vectors .")
	}
}

func itoa(n int64) string {
	b, _ := json.Marshal(n)
	return string(b)
}
