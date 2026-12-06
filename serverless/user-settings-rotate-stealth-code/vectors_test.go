//go:build !wasip1

// user-settings.rotate-stealth-code's commit as shared vectors
// (tests/vectors/user-settings-rotate-stealth-code-ops.json), RUN against a
// real SQLite by tests/specs/user-settings-update-sql.test.ts: a rotation is a
// decision on the settings' invite_code. The device's code is
// sent once and never stored: the vectors hold its tag as zeros — an argument,
// never a statement.
// Regenerate after a deliberate change:
// WRITE_USER_SETTINGS_ROTATE_STEALTH_CODE_VECTORS=1 go test -count=1 -run TestRotate_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

func TestRotate_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	cases := []struct{ name, device, body string }{
		{"A rotates at base 0", "did-A", `{"user_id":"user-1","nonce":"r-a1","base_seq":0,"invite_code":"ABC234"}`},
		{"B rotates at base 0", "did-B", `{"user_id":"user-1","nonce":"r-b1","base_seq":0,"invite_code":"ABC234"}`},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.SetTestPepper()
		oh.Host.ClockMs = 1761904800000
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.CallerDeviceID = c.device
		oh.Host.QueryResults = []string{finished, oh.NoRecord}
		oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto} // the pair-code budget's, the commit
		ack := oh.RunMain(t, main, c.body)
		if !strings.Contains(ack, `"rotated":true`) || strings.Contains(ack, "ABC234") {
			t.Fatalf("%s: answered %s", c.name, ack)
		}
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		tag, err := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormCode, "ABC234")
		if err != nil {
			t.Fatal(err)
		}
		// The vectors hold the tag as an argument of zeros.
		raw := strings.ReplaceAll(oh.Host.TxOps[len(oh.Host.TxOps)-1], tag, strings.Repeat("0", len(tag)))
		if strings.Contains(raw, "ABC234") {
			t.Fatalf("%s: the code is in the commit: %s", c.name, raw)
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "user-settings-rotate-stealth-code-ops.json")
	if os.Getenv("WRITE_USER_SETTINGS_ROTATE_STEALTH_CODE_VECTORS") == "1" {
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
		t.Fatal("user-settings.rotate-stealth-code's statements changed: run tests/specs/user-settings-update-sql against the new ones — " +
			"WRITE_USER_SETTINGS_ROTATE_STEALTH_CODE_VECTORS=1 go test -count=1 -run TestRotate_vectors .")
	}
}
