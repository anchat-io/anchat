//go:build !wasip1

// group.ban's commit as shared vectors (tests/vectors/group-unban-ops.json), RUN
// against a real SQLite with db/schema.server.sql by tests/specs/group-ban-sql.test.ts:
// the ban row, the removal, the declined request, the guard and every audience
// are executed, not only matched as text. Regenerate after a
// deliberate change: WRITE_GROUP_UNBAN_VECTORS=1 go test -count=1 -run _vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestUnban_vectors(t *testing.T) {
	at := func(base, change string) string {
		return strings.NewReplacer(`"base_seq":7`, `"base_seq":`+base, `"u-1"`, `"`+change+`"`).Replace(body)
	}
	got := []sqlVector{
		{"admin-1 unbans user-2", commitOf(t, "wallet-admin", body, reads("ADMIN"))},
		// Another device of admin-1's, deciding at base 0 and at base 2.
		{"admin-1 unbans user-2 from did-B at base 0", commitFrom(t, "did-B", "wallet-admin", at("0", "u-b0"), reads("ADMIN"))},
		{"admin-1 unbans user-2 from did-B at base 2", commitFrom(t, "did-B", "wallet-admin", at("2", "u-b2"), reads("ADMIN"))},
	}
	writeOrCompare(t, got, "group-unban-ops.json", "WRITE_GROUP_UNBAN_VECTORS")
}

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

// vectorClock fixes the server's clock, so the statements are the same on
// every run.
const vectorClock = 1792742400000

func commitOf(t *testing.T, jwt, body string, reads []string) json.RawMessage {
	t.Helper()
	return commitFrom(t, oh.TestSessionDeviceID, jwt, body, reads)
}

// commitFrom runs the function from the session's device `device` (the
// gateway's did): two of them are two deciders of one account.
func commitFrom(t *testing.T, device, jwt, body string, reads []string) json.RawMessage {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerDeviceID = device
	oh.Host.ClockMs = vectorClock
	oh.Host.CallerJWT = jwt
	oh.Host.QueryResults = reads
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, body)
	for _, raw := range oh.Host.TxOps {
		var tx struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &tx); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(tx.Ops), "INSERT INTO idempotency_log") {
			return tx.Ops
		}
	}
	t.Fatalf("no commit for %s", body)
	return nil
}

func writeOrCompare(t *testing.T, got []sqlVector, file, env string) {
	t.Helper()
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", file)
	if os.Getenv(env) == "1" {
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
		t.Fatalf("the statements changed: run the SQL spec against the new ones — %s=1 go test -count=1 -run _vectors .", env)
	}
}
