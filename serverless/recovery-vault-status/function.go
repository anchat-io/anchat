// recovery-vault-status — handler for `recovery.vault-status`.
//
// Whether the account has a vault, whether it is confirmed, its R_pub and its
// KDF parameters — what a device needs to finish an interrupted signup (read
// the stored R_pub, publish genesis) or to know it can offer "I have no other
// device". NEVER THE VAULT: the sealed bytes leave only through
// `recovery.unlock`, behind the words and the throttle.
package main

import (
	oh "anchat/serverless/oramahost"
)

func main() {
	var req struct{}
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	var vaults []oh.RecoveryVault
	if err := oh.DBQueryBatchInto([]oh.DBOp{oh.RecoveryVaultQuery(caller)}, []interface{}{&vaults}); err != nil {
		oh.AckDBError("recovery.vault-status: lookup failed", err)
		return
	}
	if len(vaults) == 0 {
		oh.AckOk(map[string]interface{}{"exists": false, "confirmed": false, "recovery_pub": nil, "kdf_params": nil})
		return
	}
	v := vaults[0]
	oh.AckOk(map[string]interface{}{
		"exists":       true,
		"confirmed":    v.ConfirmedAt != nil,
		"recovery_pub": v.RecoveryPub,
		"kdf_params":   v.KdfParamsJSON(),
	})
}
