// recovery-vault-confirm — handler for `recovery.vault-confirm`.
//
// The user has been shown the six words and has retyped them. Only a
// confirmed vault may anchor a genesis: a vault whose words nobody wrote down
// would be a recovery path that does not exist, and nothing would say so.
// Idempotent — confirming a confirmed vault is a retry.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	RecoveryPub string `json:"recovery_pub"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	pub, ok := oh.DecodeB64(req.RecoveryPub, 32)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "recovery_pub must be 32 bytes, base64", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	var vaults []oh.RecoveryVault
	if err := oh.DBQueryBatchInto([]oh.DBOp{oh.RecoveryVaultQuery(caller)}, []interface{}{&vaults}); err != nil {
		oh.AckDBError("recovery.vault-confirm: lookup failed", err)
		return
	}
	if len(vaults) == 0 {
		oh.AckReason("NOT_FOUND", "no_vault", false, nil)
		return
	}
	stored, ok := oh.DecodeB64(vaults[0].RecoveryPub, 32)
	if !ok || !oh.BytesEqual(stored, pub) {
		oh.AckReason("CONFLICT", "recovery_key_mismatch", false, nil)
		return
	}
	if vaults[0].ConfirmedAt != nil {
		oh.AckOk(map[string]interface{}{"confirmed": true, "deduped": true})
		return
	}
	// Only before any roster: a vault is confirmed before the
	// genesis that commits to it, and an account whose genesis committed to
	// no recovery key never gets words — here as in recovery.vault-put.
	n, err := oh.DBExecuteV2(
		`UPDATE recovery_vaults SET confirmed_at = ?
		  WHERE user_id = ? AND recovery_pub = ? AND confirmed_at IS NULL
		    AND NOT EXISTS (SELECT 1 FROM device_rosters WHERE user_id = ?)`,
		[]interface{}{oh.NowIso(), caller, vaults[0].RecoveryPub, caller},
	)
	if err != nil {
		oh.AckDBError("recovery.vault-confirm: write failed", err)
		return
	}
	if n == 0 {
		// Nothing changed between the read and the write:
		// the vault was confirmed meanwhile — by our own retry,
		// or after an unconfirmed re-put REPLACED it with another key. Only
		// the first is this confirm succeeding; the second must not read as
		// "the words the user just typed are the ones the account uses".
		after, err := loadVault(caller)
		if err != nil {
			oh.AckDBError("recovery.vault-confirm: re-read failed", err)
			return
		}
		if after == nil {
			oh.AckReason("NOT_FOUND", "no_vault", false, nil)
			return
		}
		stored, ok := oh.DecodeB64(after.RecoveryPub, 32)
		if ok && oh.BytesEqual(stored, pub) && after.ConfirmedAt != nil {
			oh.AckOk(map[string]interface{}{"confirmed": true, "deduped": true})
			return
		}
		if ok && oh.BytesEqual(stored, pub) {
			// Still these words, still unconfirmed: a roster exists.
			oh.AckReason("CONFLICT", "recovery_words_not_addable", false, nil)
			return
		}
		oh.AckReason("CONFLICT", "recovery_key_mismatch", false, nil)
		return
	}
	oh.AckOk(map[string]interface{}{"confirmed": true})
}

func loadVault(caller string) (*oh.RecoveryVault, error) {
	var vaults []oh.RecoveryVault
	if err := oh.DBQueryBatchInto([]oh.DBOp{oh.RecoveryVaultQuery(caller)}, []interface{}{&vaults}); err != nil {
		return nil, err
	}
	if len(vaults) == 0 {
		return nil, nil
	}
	return &vaults[0], nil
}
