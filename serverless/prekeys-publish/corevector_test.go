//go:build !wasip1

// A signed prekey made by the NATIVE CORE (native/crypto-core) goes
// through the real handler: the guard takes it, and stores the suite, the keys
// and the signature exactly as the client sent them.
//
// The pair is the one `tests/specs/crypto-core-signed-prekey.test.ts` writes to
// tests/vectors/crypto-core-signed-prekey.json (the `publish` object is the
// request body the client builds), as `anchat-prekey-v5`: the pair carries the
// session suites the device accepts (V8 of the suite-2 plan).
// This server verifies no signature, by design (the peer's verifier does,
// `verifyPrekeyBundle`); what it owns, and what is pinned here, is the suite and
// session-suite checks and the shape it stores.
package main

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestPublish_acceptsASignedPrekeyTheNativeCoreMade(t *testing.T) {
	raw, err := os.ReadFile("../../tests/vectors/crypto-core-signed-prekey.json")
	if err != nil {
		t.Fatalf("the vector file: %v", err)
	}
	var vec struct {
		Publish json.RawMessage `json:"publish"`
	}
	if err := json.Unmarshal(raw, &vec); err != nil {
		t.Fatal(err)
	}
	var body struct {
		SignedPrekey struct {
			Suite         int64  `json:"suite"`
			SessionSuites *int64 `json:"session_suites"`
			SpkID         string `json:"spk_id"`
			SpkSeq        int    `json:"spk_seq"`
			X25519SpkPub  string `json:"x25519_spk_pub"`
			MlkemSpkPub   string `json:"mlkem_spk_pub"`
			DeviceSig     string `json:"device_sig"`
		} `json:"signed_prekey"`
	}
	if err := json.Unmarshal(vec.Publish, &body); err != nil {
		t.Fatal(err)
	}
	sp := body.SignedPrekey
	// The vector is v5: a pair with no advertised set is a v4 vector, which the
	// handler now refuses (no_session_suites) — named here, not as a refusal.
	if sp.SessionSuites == nil || *sp.SessionSuites == 0 {
		t.Fatal("the vector's signed prekey carries no session_suites: it is not v5 (rewrite it with crypto-core-signed-prekey.test.ts)")
	}

	out := publish(t, string(vec.Publish), noMark, commit(1, sp.SpkID, sp.SpkSeq))
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"spk_published":true`) {
		t.Fatalf("a pair the core made must be accepted, got %s", out)
	}

	var stored []interface{}
	for _, raw := range oh.Host.TxOps {
		var batch struct {
			Ops []oh.DBOp `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			t.Fatal(err)
		}
		for _, op := range batch.Ops {
			if strings.HasPrefix(op.SQL, "INSERT OR IGNORE INTO user_signed_prekeys") {
				stored = op.Args
			}
		}
	}
	if stored == nil {
		t.Fatal("the pair was not stored")
	}
	// (user_id, device_id, spk_id, x25519_spk_pub, mlkem_spk_pub, device_sig, created_at, suite, session_suites)
	want := []interface{}{sp.SpkID, sp.X25519SpkPub, sp.MlkemSpkPub, sp.DeviceSig}
	for i, w := range want {
		if stored[2+i] != w {
			t.Fatalf("stored column %d is %v, the client sent %v", 2+i, stored[2+i], w)
		}
	}
	if suite, _ := stored[7].(float64); int64(suite) != sp.Suite || sp.Suite == 0 {
		t.Fatalf("the suite is stored beside the pair: got %v, sent %d", stored[7], sp.Suite)
	}
	if set, _ := stored[8].(float64); int64(set) != *sp.SessionSuites {
		t.Fatalf("the advertised set is stored as the core signed it: got %v, sent %d", stored[8], *sp.SessionSuites)
	}
}
