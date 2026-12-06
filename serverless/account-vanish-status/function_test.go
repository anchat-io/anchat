//go:build !wasip1

// account.vanish-status serves the signed statement to a device that can no
// longer resolve its account, with no caller mapping at all.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func script(batch string) {
	oh.ResetHost()
	// No JWT subject that maps to a user: the wallets are gone. Nothing here
	// may depend on one.
	oh.Host.CallerJWT = "wallet-of-a-vanished-account"
	oh.Host.BatchResults = []string{batch}
}

var statement = map[string]interface{}{
	"device_id": "ios-phone", "roster_version": 3, "nonce": "bm9uY2U=", "signed_at": "2026-09-28T10:00:00.000Z",
	"device_sig": "c2ln", "vanished_at": "2026-09-28T10:00:01.000Z",
	"cred_ed25519_pub": "ZWQ=", "cred_x25519_pub": "eA==", "cred_mlkem_pub": "bQ==",
	"cred_account_sig": "YQ==", "cred_created_at": "2026-09-25T10:00:00.000Z", "cred_expires_at": "2026-12-25T10:00:00.000Z",
}

func TestVanishStatus_servesTheStatementCredentialAndLinks(t *testing.T) {
	script(oh.BatchOf(
		[]interface{}{statement},
		[]interface{}{map[string]interface{}{"roster_version": 3, "roster_blob": "{}", "account_sig": "a", "cosig": "c"}},
	))
	out := oh.RunMain(t, main, `{"user_id":"user-1","after_version":2}`)
	for _, want := range []string{
		`"vanished":true`, `"device_id":"ios-phone"`, `"roster_version":3`, `"device_sig":"c2ln"`,
		`"timestamp":"2026-09-28T10:00:00.000Z"`, `"ed25519_pub":"ZWQ="`, `"cosig":"c"`,
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	if oh.Wrote() {
		t.Fatal("a status read writes nothing")
	}
}

func TestVanishStatus_anAccountNotVanishedSaysSo(t *testing.T) {
	// Two facts, two answers: "nothing was vanished" is not "not found".
	script(oh.BatchOf([]interface{}{}, []interface{}{}))
	out := oh.RunMain(t, main, `{"user_id":"user-1","after_version":0}`)
	if !strings.Contains(out, `"vanished":false`) || strings.Contains(out, "NOT_FOUND") {
		t.Fatalf("want vanished:false, got %s", out)
	}
}

func TestVanishStatus_refusesAMissingAfterVersion(t *testing.T) {
	script("")
	out := oh.RunMain(t, main, `{"user_id":"user-1"}`)
	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("want VALIDATION_FAILED, got %s", out)
	}
}

func TestVanishStatus_refusesALinkWithoutItsCosignature(t *testing.T) {
	script(oh.BatchOf(
		[]interface{}{statement},
		[]interface{}{map[string]interface{}{"roster_version": 3, "roster_blob": "{}", "account_sig": "a", "cosig": nil}},
	))
	out := oh.RunMain(t, main, `{"user_id":"user-1","after_version":2}`)
	if !strings.Contains(out, `"SERVER_ERROR"`) {
		t.Fatalf("want SERVER_ERROR, got %s", out)
	}
}
