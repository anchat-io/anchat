//go:build !wasip1

// user-settings.update's commit as shared vectors
// (tests/vectors/user-settings-update-ops.json), RUN against a real SQLite by
// tests/specs/user-settings-update-sql.test.ts with
// user-settings.rotate-stealth-code's: each setting is its own value, judged
// by what the deciding device knew. Regenerate after a
// deliberate change:
// WRITE_USER_SETTINGS_UPDATE_VECTORS=1 go test -count=1 -run TestSettingsUpdate_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSettingsUpdate_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	body := func(nonce string, changes map[string]interface{}, base int) string {
		raw, _ := json.Marshal(map[string]interface{}{
			"user_id": "user-1", "nonce": nonce, "changes": changes,
			"updated_at": "2026-10-31T10:00:00.000Z", "base_seq": base,
		})
		return string(raw)
	}
	cases := []struct{ name, device, body string }{
		{"A turns notifications off at base 0", "did-A", body("n-a1", map[string]interface{}{"notifications_enabled": 0}, 0)},
		{"A picks DARK at base 0", "did-A", body("n-a2", map[string]interface{}{"theme": "DARK"}, 0)},
		{"A picks SYSTEM at base 0", "did-A", body("n-a3", map[string]interface{}{"theme": "SYSTEM"}, 0)},
		{"B picks LIGHT at base 0", "did-B", body("n-b1", map[string]interface{}{"theme": "LIGHT"}, 0)},
		{"B picks LIGHT at base 2", "did-B", body("n-b2", map[string]interface{}{"theme": "LIGHT"}, 2)},
		{"B sets a code at base 0", "did-B", body("n-b3", map[string]interface{}{"invite_code": "BCDE23"}, 0)},
		{"B turns Ghost Trail off at base 0", "did-B", body("n-b4", map[string]interface{}{"ghost_trail_enabled": 0}, 0)},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.SetTestPepper()
		oh.Host.ClockMs = 1761904800000
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.CallerDeviceID = c.device
		oh.Host.QueryResults = []string{finished, oh.NoRecord}
		// A code is charged to the pair-code budget first: its
		// transaction is not the commit.
		oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
		oh.RunMain(t, main, c.body)
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		commits := settingsWrites()
		if len(commits) != 1 {
			t.Fatalf("%s: one commit, got %d", c.name, len(commits))
		}
		if err := json.Unmarshal([]byte(commits[0]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "user-settings-update-ops.json")
	if os.Getenv("WRITE_USER_SETTINGS_UPDATE_VECTORS") == "1" {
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
		t.Fatal("user-settings.update's statements changed: run tests/specs/user-settings-update-sql against the new ones — " +
			"WRITE_USER_SETTINGS_UPDATE_VECTORS=1 go test -count=1 -run TestSettingsUpdate_vectors .")
	}
}
