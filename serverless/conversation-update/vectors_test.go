//go:build !wasip1

// conversation.update's commit as shared vectors
// (tests/vectors/conversation-update-ops.json), RUN against a real SQLite with
// db/schema.server.sql by tests/specs/conversation-update-sql.test.ts: the
// guard on what the tier gates judged, the payloads built from the row and the
// owed unpin are executed, not only matched as text.
// Regenerate after a deliberate change:
// WRITE_CONVERSATION_UPDATE_VECTORS=1 go test -count=1 -run _vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestConversationUpdate_vectors(t *testing.T) {
	body := func(changes string) string {
		return `{"conversation_id":"conv-1","updated_at":"` + updatedAt + `","nonce":"n1","base_seq":7,"changes":` + changes + `}`
	}
	reads := func(tier, conv string, more ...string) []string {
		r := []string{finished, oh.NoRecord, conv, `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"` + tier + `"}]}`}
		return append(append(r, more...), oh.NothingOwed)
	}
	// The owner, another admin, on its own device (did-O), deciding at base 0 —
	// before it had read user-1's rename at seq 1 — and at base 1.
	owner := func(nonce, base, changes string) string {
		return `{"conversation_id":"conv-1","updated_at":"` + updatedAt + `","nonce":"` + nonce +
			`","base_seq":` + base + `,"changes":` + changes + `}`
	}
	asOwner := func(conv string) []string {
		r := []string{`[{"user_id":"owner","is_active":1}]`, oh.NoRecord, conv, `[{"role":"OWNER"}]`, `{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`}
		return append(r, oh.NothingOwed)
	}
	got := []sqlVector{
		{"rename", commitOf(t, "wallet-1", body(`{"name":"New"}`), reads("VIP", group("", 0, "")))},
		{"owner renames at base 0", commitFrom(t, "did-O", "wallet-owner", owner("o1", "0", `{"name":"Mine"}`), asOwner(group("VIP", 0, "")))},
		{"owner renames at base 1", commitFrom(t, "did-O", "wallet-owner", owner("o2", "1", `{"name":"Mine"}`), asOwner(group("VIP", 0, "")))},
		{"owner describes at base 0", commitFrom(t, "did-O", "wallet-owner", owner("o3", "0", `{"description":"About"}`), asOwner(group("VIP", 0, "")))},
		{"premium keeps the VIP list", commitOf(t, "wallet-1", body(`{"name":"New","join_allowed_tiers":"VIP"}`),
			reads("PREMIUM", group("VIP", 0, "")))},
		{"free admin renames", commitOf(t, "wallet-1", body(`{"name":"New"}`),
			reads("FREE", group("", 0, ""), `{"rows":[{"n":2}]}`, `{"rows":[{"n":1}]}`))},
		{"new avatar", commitOf(t, "wallet-1", body(`{"avatar_url":"ipfs://QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"}`),
			reads("VIP", group("", 0, "ipfs://QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ")))},
		{"free admin's new avatar", commitOf(t, "wallet-1", body(`{"avatar_url":"ipfs://QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"}`),
			reads("FREE", group("", 0, "ipfs://QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"), `{"rows":[{"n":2}]}`, `{"rows":[{"n":1}]}`))},
	}
	writeOrCompare(t, got, "conversation-update-ops.json", "WRITE_CONVERSATION_UPDATE_VECTORS")
}

// The read a refusal makes to hand the group back (refusedWithGroup), as a
// vector the SQL spec RUNS: a member gets the group at the topic's tip, a
// caller outside it gets nothing.
func TestConversationUpdate_restoreReadVector(t *testing.T) {
	edit(t, "VIP", group("", 0, ""), `{"slug":"taken-one"}`, oh.TxAuto,
		`[{"conversation_id":"conv-9"}]`, groupRow)
	q := oh.Host.Queries[len(oh.Host.Queries)-1]
	var args []interface{}
	if err := json.Unmarshal([]byte(q.Args), &args); err != nil {
		t.Fatal(err)
	}
	ops, _ := json.Marshal([]map[string]interface{}{{"kind": "query", "sql": q.Query, "args": args}})
	writeOrCompare(t, []sqlVector{{"restore read", ops}}, "conversation-update-restore-read.json",
		"WRITE_CONVERSATION_UPDATE_VECTORS")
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
// did): another decider.
func commitFrom(t *testing.T, device, jwt, body string, reads []string, batch ...string) json.RawMessage {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerDeviceID = device
	oh.Host.ClockMs = vectorClock
	oh.Host.CallerJWT = jwt
	oh.Host.QueryResults = reads
	oh.Host.BatchResults = batch
	oh.Host.TxResults = []string{oh.TxAuto}
	var b struct {
		Changes json.RawMessage `json:"changes"`
	}
	_ = json.Unmarshal([]byte(body), &b)
	storedAvatars(string(b.Changes))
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
