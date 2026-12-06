//go:build !wasip1

// subscription.crypto-confirm's credit as shared vectors
// (tests/vectors/crypto-confirm-ops.json), RUN against a real SQLite by
// tests/specs/crypto-confirm-sql.test.ts: a credit, the same transaction named
// for a second quote, and a second transaction for a credited quote are
// executed, not only matched as text. Regenerate after a
// deliberate change:
// WRITE_CRYPTO_CONFIRM_VECTORS=1 go test -count=1 -run TestConfirm_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	quoteID2 = "7a1c2d3e-4f50-4617-8899-aabbccddeeff"
	// base58(sha512("payment-b")).
	sigB = "3Pyu4uQxBG46xRrUNiR1EK4dSdzjS7BnXQt1Q9hY5Ldqa6HpWJLFD7LhJ45aVX7hqf3CGjrCcvkXv7F4wnG7hswr"
)

func TestConfirm_vectors(t *testing.T) {
	type vector struct {
		Name      string          `json:"name"`
		QuoteID   string          `json:"quote_id"`
		Signature string          `json:"signature"`
		Ops       json.RawMessage `json:"ops"`
	}
	cases := []struct{ name, quote, sig string }{
		{"Q1 paid with A", quoteID, sig},
		{"Q2 paid with A", quoteID2, sig},
		{"Q1 paid with B", quoteID, sigB},
	}
	var got []vector
	for _, c := range cases {
		confirming(usdcTx(payer, 20_000_000, oh.USDCMint, usdcAta), quote(quotedMs), unused, noActive)
		oh.RunMain(t, main, `{"quote_id":"`+c.quote+`","signature":"`+c.sig+`"}`)
		var ops json.RawMessage
		for _, raw := range oh.Host.TxOps {
			var batch struct {
				Ops json.RawMessage `json:"ops"`
			}
			if err := json.Unmarshal([]byte(raw), &batch); err != nil {
				t.Fatalf("%s: decode: %v", c.name, err)
			}
			if ops == nil {
				ops = batch.Ops
			}
		}
		if ops == nil {
			t.Fatalf("%s: no commit", c.name)
		}
		got = append(got, vector{c.name, c.quote, c.sig, ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "crypto-confirm-ops.json")
	if os.Getenv("WRITE_CRYPTO_CONFIRM_VECTORS") == "1" {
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
		t.Fatal("subscription.crypto-confirm's statements changed: run tests/specs/crypto-confirm-sql against the new ones — " +
			"WRITE_CRYPTO_CONFIRM_VECTORS=1 go test -count=1 -run TestConfirm_vectors .")
	}
}
