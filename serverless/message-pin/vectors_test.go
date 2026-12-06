//go:build !wasip1

// The exact statements message.pin commits, as shared vectors
// (tests/vectors/message-pin-ops.json): this test fails when the code no longer
// produces them, and tests/specs/message-pin-sql.test.ts RUNS them against a real
// SQLite with db/schema.server.sql. Regenerate after a
// deliberate change:
// WRITE_MESSAGE_PIN_VECTORS=1 go test -count=1 -run TestMessagePin_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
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
	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("want one commit, got %d", len(oh.Host.TxOps))
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

// scriptOn scripts a pin by user-1, an admin, from the session's device `did`.
func scriptOn(did string) {
	script(group, admin, stands, oh.TxAuto)
	oh.Host.CallerDeviceID = did
}

// pinOf is a pin of m-1 under `pinID`, decided at `base`.
func pinOf(pinID string, base int) string {
	return `{"pin_id":"` + pinID + `","conversation_id":"c-1","message_id":"m-1","pinned_by":"user-1",` +
		`"pinned_at":"2026-10-31T10:00:00.000Z","base_seq":` + strconv.Itoa(base) + `}`
}

func TestMessagePin_vectors(t *testing.T) {
	got := []sqlVector{
		{"pin m-1", commitOf(t, func() { script(group, admin, stands, oh.TxAuto) }, pin)},
		// Two devices of one admin deciding the same message's pin,
		// RUN with message.unpin's vectors in tests/specs/message-pin-sql.
		{"A pins m-1 at base 0", commitOf(t, func() { scriptOn("did-A") }, pinOf("pin-a1", 0))},
		{"B pins m-1 at base 0", commitOf(t, func() { scriptOn("did-B") }, pinOf("pin-b1", 0))},
		{"B pins m-1 at base 2", commitOf(t, func() { scriptOn("did-B") }, pinOf("pin-b2", 2))},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "message-pin-ops.json")
	if os.Getenv("WRITE_MESSAGE_PIN_VECTORS") == "1" {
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
		t.Fatal("message.pin's statements changed: run tests/specs/message-pin-sql against the new ones — " +
			"WRITE_MESSAGE_PIN_VECTORS=1 go test -count=1 -run TestMessagePin_vectors .")
	}
}
