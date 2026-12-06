//go:build !wasip1

// A confirm confirms the vault the user was shown the words for, and nothing
// else.
package main

import (
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	pub   = append(make([]byte, 31), 1)
	other = append(make([]byte, 31), 2)
)

func vault(p []byte, confirmed interface{}) string {
	return oh.BatchOf([]interface{}{map[string]interface{}{
		"recovery_pub": oh.B64(p), "vault": "v", "nonce": "n", "kdf_params": "{}", "verifier_hash": "h",
		"created_at": "2026-09-25T10:00:00.000Z", "confirmed_at": confirmed,
	}})
}

func script(first string, affected int, after string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	oh.Host.BatchResults = []string{first, after}
	oh.Host.ExecuteResults = []string{`{"rows_affected":` + strconv.Itoa(affected) + `}`}
}

func confirm(p []byte) string { return `{"recovery_pub":"` + oh.B64(p) + `"}` }

func TestConfirm_confirmsTheVaultOfTheseWords(t *testing.T) {
	script(vault(pub, nil), 1, "")
	if out := oh.RunMain(t, main, confirm(pub)); !strings.Contains(out, `"confirmed":true`) || strings.Contains(out, "deduped") {
		t.Fatalf("want confirmed, got %s", out)
	}
}

// Nothing changed between the read and the write. Our own retry, confirmed
// meanwhile: ok. A re-put that REPLACED the vault with another key, then was
// confirmed: that is not this confirm succeeding — it used to answer ok.
func TestConfirm_aWriteThatChangedNothingIsJudgedByWhatTheVaultNowIs(t *testing.T) {
	script(vault(pub, nil), 0, vault(pub, "2026-09-25T10:01:00.000Z"))
	if out := oh.RunMain(t, main, confirm(pub)); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("our own confirm landed first: want ok deduped, got %s", out)
	}

	script(vault(pub, nil), 0, vault(other, "2026-09-25T10:01:00.000Z"))
	if out := oh.RunMain(t, main, confirm(pub)); !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "recovery_key_mismatch") {
		t.Fatalf("another key was confirmed: want CONFLICT recovery_key_mismatch, got %s", out)
	}

	script(vault(pub, nil), 0, vault(other, nil))
	if out := oh.RunMain(t, main, confirm(pub)); !strings.Contains(out, "recovery_key_mismatch") {
		t.Fatalf("the vault was replaced and is unconfirmed: want recovery_key_mismatch, got %s", out)
	}
}

// A vault is confirmed before the genesis that commits to it,
// never after one. The confirm is conditional on no roster, and a confirm that
// changed nothing on the same, still unconfirmed vault is told why.
func TestConfirm_neverAfterTheAccountHasARoster(t *testing.T) {
	script(vault(pub, nil), 0, vault(pub, nil))
	out := oh.RunMain(t, main, confirm(pub))
	if !strings.Contains(out, "recovery_words_not_addable") {
		t.Fatalf("want recovery_words_not_addable, got %s", out)
	}
	if !oh.Executed("NOT EXISTS (SELECT 1 FROM device_rosters WHERE user_id = ?)") {
		t.Fatal("the confirm must be conditional on no roster")
	}
}
