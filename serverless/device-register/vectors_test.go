//go:build !wasip1

// device.register's commit as shared vectors (tests/vectors/device-register-ops.json),
// RUN against a real SQLite by tests/specs/device-register-sql.test.ts: the
// upsert on (user, platform) that replaces the device id, and a device id
// another account's row holds failing the commit at the change. Regenerate after a deliberate change:
// WRITE_DEVICE_REGISTER_VECTORS=1 go test -count=1 -run TestDeviceRegister_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestDeviceRegister_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	body := func(device, at string) string {
		return `{"device_id":"` + device + `","user_id":"U","platform":"ios","fingerprint":"Apple-iPhone",` +
			`"registered_at":"` + at + `"}`
	}
	cases := []struct{ name, body string }{
		{"U registers dev-1", body("dev-1", "2026-10-23T10:00:00.000Z")},
		{"U registers dev-2", body("dev-2", "2026-10-23T11:00:00.000Z")},
		{"U registers dev-x", body("dev-x", "2026-10-23T12:00:00.000Z")},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-u"
		oh.Host.QueryResults = []string{`[{"user_id":"U","is_active":1}]`, oh.NoRecord}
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
	path := filepath.Join("..", "..", "tests", "vectors", "device-register-ops.json")
	if os.Getenv("WRITE_DEVICE_REGISTER_VECTORS") == "1" {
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
		t.Fatal("device.register's statements changed: run tests/specs/device-register-sql against the new ones — " +
			"WRITE_DEVICE_REGISTER_VECTORS=1 go test -count=1 -run TestDeviceRegister_vectors .")
	}
}
