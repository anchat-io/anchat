//go:build !wasip1

// message.unpin's commit as shared vectors (tests/vectors/message-unpin-ops.json),
// RUN against a real SQLite by tests/specs/message-pin-sql.test.ts with
// message.pin's: an unpin queued on a device that never saw another decider's
// later pin is refused `stale_write` and writes nothing.
// Regenerate after a deliberate change:
// WRITE_MESSAGE_UNPIN_VECTORS=1 go test -count=1 -run TestMessageUnpin_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestMessageUnpin_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	body := func(nonce string, base int) string {
		return `{"conversation_id":"c-1","message_id":"m-1","unpinned_by":"user-1","nonce":"` + nonce +
			`","base_seq":` + strconv.Itoa(base) + `}`
	}
	group, admin := `[{"conversation_type":"GROUP"}]`, `[{"role":"ADMIN"}]`
	cases := []struct{ name, device, body, conv, standing string }{
		{"A unpins m-1 at base 1", "did-A", body("unpin-a1", 1), group, admin},
		{"B unpins m-1 at base 0", "did-B", body("unpin-b1", 0), group, admin},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.ClockMs = 1790000000000
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.CallerDeviceID = c.device
		oh.Host.QueryResults = []string{finished, oh.NoRecord, c.conv, c.standing}
		oh.Host.TxResults = []string{oh.TxAuto}
		oh.RunMain(t, main, c.body)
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
	path := filepath.Join("..", "..", "tests", "vectors", "message-unpin-ops.json")
	if os.Getenv("WRITE_MESSAGE_UNPIN_VECTORS") == "1" {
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
		t.Fatal("message.unpin's statements changed: run tests/specs/message-pin-sql against the new ones — " +
			"WRITE_MESSAGE_UNPIN_VECTORS=1 go test -count=1 -run TestMessageUnpin_vectors .")
	}
}
