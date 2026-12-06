//go:build !wasip1

// The vault is written once: replaced only while unconfirmed and
// before any roster; identical re-puts are retries; anything else is refused.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	pub   = oh.B64(make([]byte, 32))
	other = oh.B64(append(make([]byte, 31), 1))
	nonce = oh.B64(make([]byte, 24))
	vhash = oh.B64(make([]byte, 32))
)

func put(recoveryPub, kdf string) string {
	return `{"recovery_pub":"` + recoveryPub + `","vault":"c2VhbGVk","nonce":"` + nonce + `","kdf_params":` + kdf +
		`,"verifier_hash":"` + vhash + `","created_at":"2026-09-25T10:00:00.000Z"}`
}

func script(vault []interface{}, rosters int) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	oh.Host.BatchResults = []string{oh.BatchOf(vault, []interface{}{map[string]interface{}{"n": rosters}})}
	oh.Host.ExecuteResults = []string{`{"rows_affected":1}`}
}

func row(confirmed interface{}) map[string]interface{} {
	return map[string]interface{}{
		"recovery_pub": pub, "vault": "c2VhbGVk", "nonce": nonce, "kdf_params": `{"alg":"argon2id","m":65536}`,
		"verifier_hash": vhash, "created_at": "2026-09-25T10:00:00.000Z", "confirmed_at": confirmed,
	}
}

func TestVaultPut_storesTheFirstVaultUnconfirmed(t *testing.T) {
	script([]interface{}{}, 0)
	out := oh.RunMain(t, main, put(pub, `{"alg":"argon2id","m":65536}`))
	if !strings.Contains(out, `"confirmed":false`) || !oh.Executed("INSERT INTO recovery_vaults") {
		t.Fatalf("want stored, got %s", out)
	}
}

func TestVaultPut_theSameVaultAgainIsARetryEvenReformatted(t *testing.T) {
	script([]interface{}{row("2026-09-25T10:01:00.000Z")}, 1)
	out := oh.RunMain(t, main, put(pub, `{ "alg": "argon2id", "m": 65536 }`))
	if !strings.Contains(out, `"deduped":true`) || oh.Wrote() {
		t.Fatalf("want deduped, got %s", out)
	}
}

func TestVaultPut_aConfirmedVaultNeverChanges(t *testing.T) {
	script([]interface{}{row("2026-09-25T10:01:00.000Z")}, 1)
	out := oh.RunMain(t, main, put(other, `{"alg":"argon2id","m":65536}`))
	if !strings.Contains(out, "recovery_vault_exists") || oh.Wrote() {
		t.Fatalf("want recovery_vault_exists, got %s", out)
	}
}

func TestVaultPut_anUnconfirmedVaultIsReplacedOnlyBeforeAnyRoster(t *testing.T) {
	script([]interface{}{row(nil)}, 0)
	if out := oh.RunMain(t, main, put(other, `{"alg":"argon2id","m":65536}`)); !strings.Contains(out, `"ok":true`) ||
		!oh.Executed("UPDATE recovery_vaults") {
		t.Fatalf("want replaced, got %s", out)
	}
	script([]interface{}{row(nil)}, 1)
	if out := oh.RunMain(t, main, put(other, `{"alg":"argon2id","m":65536}`)); !strings.Contains(out, `"CONFLICT"`) || oh.Wrote() {
		t.Fatalf("want CONFLICT once a roster exists, got %s", out)
	}
}

func TestVaultPut_kdfParamsMustBeAnObject(t *testing.T) {
	script([]interface{}{}, 0)
	if out := oh.RunMain(t, main, put(pub, `"argon2id"`)); !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("want VALIDATION_FAILED, got %s", out)
	}
}

// An account created without recovery words never gets them later. Its roster already exists and commits
// to "no recovery key"; a vault would be words that open nothing.
func TestVaultPut_wordsAreNeverAddedToAnAccountThatHasARoster(t *testing.T) {
	script([]interface{}{}, 1)
	if out := oh.RunMain(t, main, put(pub, `{"alg":"argon2id","m":65536}`)); !strings.Contains(out, "recovery_words_not_addable") || oh.Wrote() {
		t.Fatalf("want recovery_words_not_addable, got %s", out)
	}

	// A genesis without words landing between the read and the write: the
	// write is conditional on no roster, and changes nothing.
	script([]interface{}{}, 0)
	oh.Host.ExecuteResults = []string{`{"rows_affected":0}`}
	out := oh.RunMain(t, main, put(pub, `{"alg":"argon2id","m":65536}`))
	if !strings.Contains(out, "recovery_words_not_addable") {
		t.Fatalf("want recovery_words_not_addable, got %s", out)
	}
	if !oh.Executed("WHERE NOT EXISTS (SELECT 1 FROM device_rosters WHERE user_id = ?)") {
		t.Fatal("the first write must be conditional on no roster")
	}
}
