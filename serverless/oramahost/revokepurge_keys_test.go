//go:build !wasip1

// A removal keeps, in its own purge, the public keys a still-owed session of
// the removed device is proved by (migration 0158) —
// before the credential goes — and nothing for a device with no session owed.
// The purge's statements are shared vectors (tests/vectors/revoke-purge-ops.json),
// RUN against a real SQLite by tests/specs/device-session-proof-sql.test.ts.
// Regenerate after a deliberate change:
// WRITE_REVOKE_PURGE_VECTORS=1 go test -count=1 -run TestRevokePurgeOps_vectors .
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRevokePurgeOps_keepsTheKeysOfASessionOwedAnEnd_beforeTheCredentialGoes(t *testing.T) {
	ops := RevokePurgeOps("carol", "pixel-carol", "2026-10-31T00:00:00.000Z")
	keep, drop := -1, -1
	for i, op := range ops {
		if strings.Contains(op.SQL, "INSERT OR IGNORE INTO revoked_device_keys") {
			keep = i
		}
		if strings.Contains(op.SQL, "DELETE FROM device_credentials") {
			drop = i
		}
	}
	// MUTATION: no copy — the device ending the removed device's session has
	// nothing to check its binding signature under, and either ends nothing or
	// takes the server's word for the pairing. MUTATION: after the delete —
	// nothing is left to copy.
	if keep < 0 || drop < 0 || keep > drop {
		t.Fatalf("the keys are copied before the credential goes: keep %d, drop %d", keep, drop)
	}
	// MUTATION: no binding condition — every removed device's keys kept for
	// good, a session owed or not.
	if !strings.Contains(ops[keep].SQL, "FROM device_session_bindings") ||
		!strings.Contains(ops[keep].SQL, "session_ended_at IS NULL") {
		t.Fatalf("kept only while a session of the device is owed an end: %s", ops[keep].SQL)
	}
}

func TestRevokePurgeOps_vectors(t *testing.T) {
	got := []struct {
		Name string `json:"name"`
		Ops  []DBOp `json:"ops"`
	}{
		{"purge pixel-carol", RevokePurgeOps("carol", "pixel-carol", "2026-10-31T00:00:00.000Z")},
		{"purge ios-carol", RevokePurgeOps("carol", "ios-carol", "2026-10-31T00:00:00.000Z")},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "revoke-purge-ops.json")
	if os.Getenv("WRITE_REVOKE_PURGE_VECTORS") == "1" {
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
		t.Fatal("the revocation purge's statements changed: run tests/specs/device-session-proof-sql against the new ones — " +
			"WRITE_REVOKE_PURGE_VECTORS=1 go test -count=1 -run TestRevokePurgeOps_vectors .")
	}
}
