//go:build !wasip1

// The exact statements conversation.privacy-exception-set commits, as shared vectors
// (tests/vectors/conversation-privacy-exception-set-ops.json): this test fails when the code no longer
// produces them, and tests/specs/conversation-privacy-exception-set-sql.test.ts RUNS them against a real
// SQLite with db/schema.server.sql. Regenerate after a
// deliberate change:
// WRITE_CONVERSATION_PRIVACY_EXCEPTION_SET_VECTORS=1 go test -count=1 -run TestPrivacyExceptionSet_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

// commitOf runs `body` with the host scripted by `prepare` (and a fixed clock,
// so the vectors are the same on every run) and returns the commit it sent.
func commitOf(t *testing.T, prepare func(), body string) json.RawMessage {
	t.Helper()
	prepare()
	oh.Host.ClockMs = 1790000000000
	oh.RunMain(t, main, body)
	// The device's standing is read in a batch of its own, ahead of the commit;
	// the commit is the last batch sent.
	if len(oh.Host.TxOps) != 2 {
		t.Fatalf("want the device's standing and one commit, got %d batches", len(oh.Host.TxOps))
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[1]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

func TestPrivacyExceptionSet_vectors(t *testing.T) {
	got := []sqlVector{
		{"old build revokes ghost and voice", commitOf(t, func() { script(stored(1, 0, 1)) }, body(`"ghost_trail_exempt":0,"voice_mask_exempt":0`))},
		{"revoke wallet", commitOf(t, func() { script(stored(1, 0, 1)) }, body(`"wallet_cloak_exempt":0`))},
		{"grant voice", commitOf(t, func() { script(voiceGrantReads...) }, body(`"voice_mask_exempt":1`))},
		{"grant ghost", commitOf(t, func() { script(stored(0, 0, 0), `[]`, `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"VIP"}]}`) }, body(`"ghost_trail_exempt":1`))},
		{"grant ghost and revoke voice", commitOf(t, func() { script(stored(0, 1, 0), `[]`, `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"VIP"}]}`) }, body(`"ghost_trail_exempt":1,"voice_mask_exempt":0`))},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "conversation-privacy-exception-set-ops.json")
	if os.Getenv("WRITE_CONVERSATION_PRIVACY_EXCEPTION_SET_VECTORS") == "1" {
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
		t.Fatal("conversation.privacy-exception-set's statements changed: run tests/specs/conversation-privacy-exception-set-sql against the new ones — " +
			"WRITE_CONVERSATION_PRIVACY_EXCEPTION_SET_VECTORS=1 go test -count=1 -run TestPrivacyExceptionSet_vectors .")
	}
}
