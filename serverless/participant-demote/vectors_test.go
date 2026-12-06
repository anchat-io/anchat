//go:build !wasip1

// participant.demote's commit as shared vectors
// (tests/vectors/participant-demote-ops.json), RUN against a real SQLite with
// db/schema.server.sql by tests/specs/participant-demote-sql.test.ts: the guard,
// the stamped row and the participants' feeds are executed, not only matched as
// text. Regenerate after a deliberate change:
// WRITE_PARTICIPANT_DEMOTE_VECTORS=1 go test -count=1 -run _vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestDemote_vectors(t *testing.T) {
	reads := append(append([]string{finished, oh.NoRecord, isGroup}, gatesPass...), oh.NothingOwed)
	batch := oh.GuardReads(&head, owner, user2)
	// Another device of the owner's, deciding at base 0 — before
	// it had read anything of the group — and at base 2.
	at := func(base string) string {
		return strings.Replace(strings.Replace(body, `"base_seq":7`, `"base_seq":`+base, 1), `"n-1"`, `"n-b`+base+`"`, 1)
	}
	got := []sqlVector{
		{"demote user-2", commitOf(t, "wallet-owner", body, reads, batch)},
		{"demote user-2 from did-B at base 0", commitFrom(t, "did-B", "wallet-owner", at("0"), reads, batch)},
		{"demote user-2 from did-B at base 2", commitFrom(t, "did-B", "wallet-owner", at("2"), reads, batch)},
	}
	writeOrCompare(t, got, "participant-demote-ops.json", "WRITE_PARTICIPANT_DEMOTE_VECTORS")
}

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

// vectorClock fixes the server's clock, so the statements are the same on
// every run.
const vectorClock = 1792742400000

// commitOf runs the function on `body` with `reads` answered in order and
// returns the statements of its commit — the transaction holding its record.
func commitOf(t *testing.T, jwt, body string, reads []string, batch ...string) json.RawMessage {
	t.Helper()
	return commitFrom(t, oh.TestSessionDeviceID, jwt, body, reads, batch...)
}

// commitFrom is commitOf from the session's device `device` (the gateway's
// did): two of them are two deciders of one account.
func commitFrom(t *testing.T, device, jwt, body string, reads []string, batch ...string) json.RawMessage {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerDeviceID = device
	oh.Host.ClockMs = vectorClock
	oh.Host.CallerJWT = jwt
	oh.Host.QueryResults = reads
	oh.Host.BatchResults = batch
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

// writeOrCompare writes the vectors under `env`=1, and otherwise fails when
// the code no longer produces the ones the SQL spec runs.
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
