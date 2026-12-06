//go:build !wasip1

package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

// The family glogcrypto.go names, against the real log token family: a genuine
// token redeems to its spent hash, the wrong day is GLOG_KEY_DAY with the
// server's day, a forged or repeated token GLOG_BUDGET, a malformed one
// VALIDATION_FAILED; the set check is introvoprf's. This file is the same in
// every group-log function that takes tokens.

// 2026-11-15 12:00 UTC.
const adapterClock = int64(1794744000000)

func glogToken(t *testing.T, seed []byte, l introvoprf.GlogLabel, day int64, nonceByte byte) json.RawMessage {
	t.Helper()
	root, err := introvoprf.DeriveGlogRoot(seed, l)
	if err != nil {
		t.Fatal(err)
	}
	nonce := bytes.Repeat([]byte{nonceByte}, 32)
	y, err := root.Evaluate(introvoprf.GlogTokenInput(l, nonce), introvoprf.GlogInfo(l, day))
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]interface{}{"d": day, "t": base64.StdEncoding.EncodeToString(nonce), "y": base64.StdEncoding.EncodeToString(y)})
	return raw
}

func TestGlogCrypto_redeemsTheFamilysTokensAndNothingElse(t *testing.T) {
	seed := bytes.Repeat([]byte{0xab}, 32)
	day := oh.GlogDayOf(adapterClock)
	good := glogToken(t, seed, introvoprf.GlogWrite, day, 1)
	hashes, refusal, _ := glogCrypto.RedeemGlogTokens(seed, oh.GlogLabelWrite, [][]byte{good}, adapterClock)
	want := introvoprf.GlogSpentHash(day, introvoprf.GlogTokenInput(introvoprf.GlogWrite, bytes.Repeat([]byte{1}, 32)))
	if refusal != "" || len(hashes) != 1 || hashes[0] != want {
		t.Fatalf("a genuine write token: %v %q", hashes, refusal)
	}
	for name, c := range map[string]struct {
		tokens  [][]byte
		label   string
		refusal string
	}{
		"tomorrow's token":       {[][]byte{glogToken(t, seed, introvoprf.GlogWrite, day+1, 1)}, oh.GlogLabelWrite, oh.GlogKeyDay},
		"a read token for write": {[][]byte{glogToken(t, seed, introvoprf.GlogRead, day, 1)}, oh.GlogLabelWrite, oh.GlogBudget},
		"another seed's token":   {[][]byte{glogToken(t, bytes.Repeat([]byte{0xcd}, 32), introvoprf.GlogWrite, day, 1)}, oh.GlogLabelWrite, oh.GlogBudget},
		"the same token twice":   {[][]byte{good, good}, oh.GlogLabelWrite, oh.GlogBudget},
		"a malformed token":      {[][]byte{json.RawMessage(`{"d":1,"t":"x","y":"y"}`)}, oh.GlogLabelWrite, "VALIDATION_FAILED"},
	} {
		if _, got, _ := glogCrypto.RedeemGlogTokens(seed, c.label, c.tokens, adapterClock); got != c.refusal {
			t.Errorf("%s: %q, want %q", name, got, c.refusal)
		}
	}
	if _, _, current := glogCrypto.RedeemGlogTokens(seed, oh.GlogLabelWrite, [][]byte{glogToken(t, seed, introvoprf.GlogWrite, day+1, 1)}, adapterClock); current != day {
		t.Fatalf("GLOG_KEY_DAY names the server's day: %d", current)
	}
	pub := ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey)
	if !glogCrypto.CheckGlogSetKey(pub) || glogCrypto.CheckGlogSetKey(make([]byte, 32)) {
		t.Fatal("the set check: an Ed25519 key passes, the identity's neighbour does not")
	}
}

func TestGlogCrypto_mainReadsItsRequestFirst(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = adapterClock
	oh.GlogTestSecrets()
	out := oh.RunMain(t, main, "not json")
	if !strings.Contains(out, `"code":"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a request that is not JSON: %s", out)
	}
}
