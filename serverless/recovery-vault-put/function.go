// recovery-vault-put — handler for `recovery.vault-put`.
//
// VAULT FIRST. At signup the device generates the recovery key R and the six
// recovery words, seals R's private half under a key only the seed AND the
// words derive, and stores the sealed vault here — before genesis, which is
// refused unless this vault is confirmed and names the same R_pub. So no
// account exists whose roster commits to an R that no vault holds.
//
// WRITTEN ONCE (the words never change):
//   - none yet: stored, unconfirmed;
//   - unconfirmed, and the account has no roster: replaced — the app died
//     between the put and the confirm, and the words were never shown for a
//     vault that did not land;
//   - confirmed: the identical vault again is a retry; anything else is
//     refused;
//   - none, and the account already has a roster: refused. That account was
//     created without recovery words, and they are never added
//     later — its chain commits to "no recovery key", and a vault here would
//     only be words that open nothing.
//
// The server holds R_pub, the sealed vault, its nonce, the KDF parameters and
// SHA-256(verifier) — never K, never the verifier, never R. Holding this row
// does not open the vault, and does not let anyone prove the words.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

type request struct {
	RecoveryPub string `json:"recovery_pub"`
	Vault       string `json:"vault"`
	Nonce       string `json:"nonce"`
	// The Argon2id parameters, as the JSON object the client derived with.
	KdfParams    json.RawMessage `json:"kdf_params"`
	VerifierHash string          `json:"verifier_hash"`
	CreatedAt    string          `json:"created_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	_, okPub := oh.DecodeB64(req.RecoveryPub, 32)
	_, okVault := oh.DecodeB64(req.Vault, -1)
	_, okNonce := oh.DecodeB64(req.Nonce, 24)
	_, okHash := oh.DecodeB64(req.VerifierHash, 32)
	if !okPub || !okVault || !okNonce || !okHash || req.CreatedAt == "" {
		oh.AckError("VALIDATION_FAILED",
			"recovery_pub (32 bytes), vault, nonce (24 bytes), verifier_hash (32 bytes) and created_at are required", false)
		return
	}
	kdf, ok := oh.CompactJSON(req.KdfParams)
	if !ok || len(kdf) == 0 || kdf[0] != '{' {
		oh.AckError("VALIDATION_FAILED", "kdf_params must be a JSON object", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	var vaults []oh.RecoveryVault
	var rosters []struct {
		N int64 `json:"n"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		oh.RecoveryVaultQuery(caller),
		oh.Query(`SELECT COUNT(*) AS n FROM device_rosters WHERE user_id = ?`, caller),
	}, []interface{}{&vaults, &rosters}); err != nil {
		oh.AckDBError("recovery.vault-put: lookup failed", err)
		return
	}
	if len(rosters) == 0 {
		oh.AckError("STORAGE_ERROR", "roster count lookup returned no row", true)
		return
	}
	// The stored text is what the client sent; comparison is on compact JSON.
	stored := string(req.KdfParams)

	if len(vaults) == 0 {
		if rosters[0].N > 0 {
			oh.AckReason("CONFLICT", "recovery_words_not_addable", false, nil)
			return
		}
		// Written only while the account still has no roster: a genesis
		// without words landing between the read and this write leaves it
		// with none, and the words are refused as above.
		n, err := oh.DBExecuteV2(
			`INSERT INTO recovery_vaults
			   (user_id, recovery_pub, vault, nonce, kdf_params, verifier_hash, created_at, confirmed_at)
			 SELECT ?, ?, ?, ?, ?, ?, ?, NULL
			  WHERE NOT EXISTS (SELECT 1 FROM device_rosters WHERE user_id = ?)`,
			[]interface{}{caller, req.RecoveryPub, req.Vault, req.Nonce, stored, req.VerifierHash, req.CreatedAt, caller},
		)
		if err != nil {
			oh.AckDBError("recovery.vault-put: write failed", err)
			return
		}
		if n == 0 {
			oh.AckReason("CONFLICT", "recovery_words_not_addable", false, nil)
			return
		}
		oh.AckOk(map[string]interface{}{"recovery_pub": req.RecoveryPub, "confirmed": false})
		return
	}

	v := vaults[0]
	storedKdf, _ := oh.CompactJSON([]byte(v.KdfParams))
	identical := v.RecoveryPub == req.RecoveryPub && v.Vault == req.Vault && v.Nonce == req.Nonce &&
		storedKdf == kdf && v.VerifierHash == req.VerifierHash
	if identical {
		oh.AckOk(map[string]interface{}{"recovery_pub": v.RecoveryPub, "confirmed": v.ConfirmedAt != nil, "deduped": true})
		return
	}
	if v.ConfirmedAt != nil {
		oh.AckReason("CONFLICT", "recovery_vault_exists", false, nil)
		return
	}
	if rosters[0].N > 0 {
		// An unconfirmed vault on an account that has a roster cannot come
		// from signup (genesis requires the vault confirmed). Refused rather
		// than replaced: replacing R under a live chain would orphan it.
		oh.AckReason("CONFLICT", "recovery_vault_unconfirmed_with_roster", false, nil)
		return
	}
	n, err := oh.DBExecuteV2(
		`UPDATE recovery_vaults
		    SET recovery_pub = ?, vault = ?, nonce = ?, kdf_params = ?, verifier_hash = ?, created_at = ?
		  WHERE user_id = ? AND confirmed_at IS NULL
		    AND NOT EXISTS (SELECT 1 FROM device_rosters WHERE user_id = ?)`,
		[]interface{}{req.RecoveryPub, req.Vault, req.Nonce, stored, req.VerifierHash, req.CreatedAt, caller, caller},
	)
	if err != nil {
		oh.AckDBError("recovery.vault-put: replace failed", err)
		return
	}
	if n == 0 {
		// Confirmed, or genesis landed, between the read and the write.
		oh.AckReason("CONFLICT", "recovery_vault_exists", false, nil)
		return
	}
	oh.AckOk(map[string]interface{}{"recovery_pub": req.RecoveryPub, "confirmed": false})
}
