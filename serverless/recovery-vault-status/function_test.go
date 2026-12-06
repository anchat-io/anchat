//go:build !wasip1

// Status says whether a vault exists and is confirmed — never the vault.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestVaultStatus_neverServesTheVault(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{map[string]interface{}{
		"recovery_pub": "cHVi", "vault": "U0VBTEVE", "nonce": "bm9uY2U=", "kdf_params": `{"alg":"argon2id"}`,
		"verifier_hash": "aGFzaA==", "created_at": "t", "confirmed_at": "t",
	}})}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"confirmed":true`) || !strings.Contains(out, `"kdf_params":{"alg":"argon2id"}`) {
		t.Fatalf("want status, got %s", out)
	}
	for _, secret := range []string{"U0VBTEVE", "bm9uY2U=", "aGFzaA=="} {
		if strings.Contains(out, secret) {
			t.Fatalf("status must not carry %s: %s", secret, out)
		}
	}
}

func TestVaultStatus_noVaultIsNullsNotEmptyStrings(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1"}]`}
	oh.Host.BatchResults = []string{oh.BatchOf([]interface{}{})}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"exists":false`) || !strings.Contains(out, `"recovery_pub":null`) || !strings.Contains(out, `"kdf_params":null`) {
		t.Fatalf("want exists:false with nulls, got %s", out)
	}
}
