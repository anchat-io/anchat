//go:build !wasip1

// device-mail.send's commit as shared vectors (tests/vectors/device-mail-send-ops.json),
// RUN in sequence against a real SQLite by tests/specs/device-mail-send-sql.test.ts: a change notice replaces the one waiting for the same device
// and a grant the grants waiting, so repeats never fill the bound. Regenerate after a
// deliberate change:
// WRITE_DEVICE_MAIL_SEND_VECTORS=1 go test -count=1 -run TestSend_vectors .
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSend_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	body := func(kind, mailID string) string {
		b := strings.Replace(mail, "profile.want", kind, 1)
		return strings.Replace(b, `"mail_id":"mail-1"`, `"mail_id":"`+mailID+`"`, 1)
	}
	var got []vector
	for _, c := range []struct{ kind, prefix string }{{"profile.changed", "notice"}, {"profile.grant", "grant"}, {"profile.want", "want"}} {
		for n := 1; n <= 9; n++ {
			name := fmt.Sprintf("%s-%d", c.prefix, n)
			script(standingOK)
			oh.Host.QueryResults = []string{
				`[{"user_id":"user-a","is_active":1}]`, `[{"c":1}]`, `[{"ghost_trail_enabled":0}]`,
			}
			if c.kind == "profile.want" {
				oh.Host.TxResults = []string{committed(1, "user-a")} // a want replaces nothing
			} else {
				oh.Host.TxResults = []string{committedNotice(1, "user-a")} // a notice and a grant start with their replace
			}
			ack := oh.RunMain(t, main, body(c.kind, name))
			writes := oh.WriteTxs(t)
			if len(writes) != 1 {
				t.Fatalf("%s: one commit, got %d (%s)", name, len(writes), ack)
			}
			var batch struct {
				Ops json.RawMessage `json:"ops"`
			}
			if err := json.Unmarshal([]byte(writes[0]), &batch); err != nil {
				t.Fatalf("%s: decode: %v", name, err)
			}
			got = append(got, vector{name, batch.Ops})
		}
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "device-mail-send-ops.json")
	if os.Getenv("WRITE_DEVICE_MAIL_SEND_VECTORS") == "1" {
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
		t.Fatal("device-mail.send's statements changed: run tests/specs/device-mail-send-sql against the new ones — " +
			"WRITE_DEVICE_MAIL_SEND_VECTORS=1 go test -count=1 -run TestSend_vectors .")
	}
}
