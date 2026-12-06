//go:build !wasip1

// subscription.gift-redeem's commit as shared vectors
// (tests/vectors/gift-redeem-ops.json), RUN against a real SQLite by
// tests/specs/gift-redeem-sql.test.ts: two accounts racing for the last use of
// a code, a revoked, expired or used-up code, an account extending what it
// holds, and the counter's own limit are executed, not only matched as text. Regenerate after a deliberate change:
// WRITE_GIFT_REDEEM_VECTORS=1 go test -count=1 -run TestRedeem_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	// The codes the spec seeds under these canonical spellings.
	codeA = "7ZXK0M3Q9R4TV8WH" // VIP 6mo
	codeB = "ABCDEFGHJKMNPQRS" // PREMIUM 1mo
)

func TestRedeem_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Hash string          `json:"hash"`
		Ops  json.RawMessage `json:"ops"`
	}
	cases := []struct{ name, user, code, tier, period string }{
		{"carol redeems A", "carol", codeA, "VIP", "6mo"},
		{"dave redeems A", "dave", codeA, "VIP", "6mo"},
		{"carol redeems B", "carol", codeB, "PREMIUM", "1mo"},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.ClockMs = clock
		oh.Host.CallerJWT = "wallet-" + c.user
		oh.Host.QueryResults = []string{
			`[{"user_id":"` + c.user + `","is_active":1}]`, oh.NoRecord,
			row(c.tier, c.period, 1, 0, 86400000, false), notRedeemed, noActive,
		}
		oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
		oh.RunMain(t, main, `{"code":"`+c.code+`"}`)
		if len(oh.Host.TxOps) != 2 {
			t.Fatalf("%s: a budget and a commit, got %d transactions", c.name, len(oh.Host.TxOps))
		}
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(oh.Host.TxOps[1]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, hashOf(c.code), batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "gift-redeem-ops.json")
	if os.Getenv("WRITE_GIFT_REDEEM_VECTORS") == "1" {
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
		t.Fatal("subscription.gift-redeem's statements changed: run tests/specs/gift-redeem-sql against the new ones — " +
			"WRITE_GIFT_REDEEM_VECTORS=1 go test -count=1 -run TestRedeem_vectors .")
	}
}
