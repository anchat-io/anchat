//go:build !wasip1

// device.session-ended's commit as a shared vector
// (tests/vectors/device-session-ended-ops.json), RUN against a real SQLite by
// tests/specs/device-session-proof-sql.test.ts: the removed device's session
// marked ended, and the keys its revocation kept to prove it gone with it once
// nothing of the device is owed. Regenerate after a
// deliberate change:
// WRITE_DEVICE_SESSION_ENDED_VECTORS=1 go test -count=1 -run TestSessionEnded_vectors .
package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSessionEnded_vectors(t *testing.T) {
	ending(standing)
	// pixel-carol's session, as the bind vectors bound it (device-bind's
	// vectorDidP), ended by ios-carol.
	session := oh.NewFakeSessionKey('P').Did
	sig := ed25519.Sign(enderKey, oh.DeviceSessionEndedMessage("carol", "ios-carol", "pixel-carol", session))
	oh.RunMain(t, main, `{"device_id":"ios-carol","revoked_device_id":"pixel-carol","session_device_id":"`+
		session+`","signature":"`+base64.StdEncoding.EncodeToString(sig)+`","evidence":"e"}`)
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if len(oh.Host.TxOps) != 2 {
		t.Fatalf("the standing read and one commit, got %d", len(oh.Host.TxOps))
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[1]), &batch); err != nil {
		t.Fatal(err)
	}
	got := []struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}{{"ios-carol ended pixel-carol's did-p", batch.Ops}}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "device-session-ended-ops.json")
	if os.Getenv("WRITE_DEVICE_SESSION_ENDED_VECTORS") == "1" {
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
		t.Fatal("device.session-ended's statements changed: run tests/specs/device-session-proof-sql against the new ones — " +
			"WRITE_DEVICE_SESSION_ENDED_VECTORS=1 go test -count=1 -run TestSessionEnded_vectors .")
	}
}
