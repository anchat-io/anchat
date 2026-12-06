//go:build !wasip1

// recovery.unlock-ack's commit as shared vectors
// (tests/vectors/recovery-unlock-ack-ops.json), RUN against a real SQLite by
// tests/specs/recovery-unlock-ack-sql.test.ts: the event at the account
// topic's next seq, its record, and the same request sent again, are
// executed, not only matched as text.
// Regenerate after a deliberate change:
// WRITE_RECOVERY_UNLOCK_ACK_VECTORS=1 go test -count=1 -run TestAck_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestAck_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	cases := []struct{ name, body string }{
		{"acknowledge through 3", `{"nonce":"user-1:recovery-unlock-ack:3","through_seq":3}`},
		{"acknowledge through 5", `{"nonce":"user-1:recovery-unlock-ack:5","through_seq":5}`},
	}
	var got []vector
	for _, c := range cases {
		script(registeredDev, 12)
		oh.Host.ClockMs = 1761213600000
		oh.RunMain(t, main, c.body)
		// The standing batch is a read; the commit is the one holding the event.
		var commit json.RawMessage
		for _, raw := range oh.Host.TxOps {
			if strings.Contains(raw, "INSERT INTO events") {
				var batch struct {
					Ops json.RawMessage `json:"ops"`
				}
				if err := json.Unmarshal([]byte(raw), &batch); err != nil {
					t.Fatalf("%s: decode: %v", c.name, err)
				}
				commit = batch.Ops
			}
		}
		if commit == nil {
			t.Fatalf("%s: no commit wrote the event", c.name)
		}
		got = append(got, vector{c.name, commit})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "recovery-unlock-ack-ops.json")
	if os.Getenv("WRITE_RECOVERY_UNLOCK_ACK_VECTORS") == "1" {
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
		t.Fatal("recovery.unlock-ack's statements changed: run tests/specs/recovery-unlock-ack-sql against the new ones — " +
			"WRITE_RECOVERY_UNLOCK_ACK_VECTORS=1 go test -count=1 -run TestAck_vectors .")
	}
}
