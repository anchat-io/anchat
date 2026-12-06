// recovery-unlock — handler for `recovery.unlock`.
//
// A device that holds the seed and has lost every other device proves the
// recovery words: it derives K from the words and the seed, then the
// verifier from K, and sends the verifier. A match returns the sealed vault,
// which only that same K opens.
//
// NO LOCK, EVER. A lock is the one thing a seed
// holder could use to keep the owner out for good — five wrong words a day
// would hold it shut, and there is no seed-only way back. So there is a
// THROTTLE instead: one attempt per 10 seconds per account, on the server's
// clock. Against 2^66 word combinations that is not a guessing channel, and
// holding throttle slots costs a seed holder a request every 10 seconds,
// forever, without ever closing the vault.
//
// EVERY FAILURE IS COUNTED AND ALERTED, the alert coalesced to at most one per
// account per hour, with the count (`recovery.unlock_failed`).
//
// The slot is claimed with one conditional write, so two attempts racing
// inside the same 10 seconds cannot both be compared: the database, not a
// read, decides who got it.
package main

import (
	oh "anchat/serverless/oramahost"
)

const (
	throttleMs   = 10 * 1000
	alertEveryMs = 60 * 60 * 1000
)

type request struct {
	Verifier string `json:"verifier"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	verifier, ok := oh.DecodeB64(req.Verifier, 32)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "verifier must be 32 bytes, base64", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	var vaults []oh.RecoveryVault
	var attempts []struct {
		LastAttemptMs int64 `json:"last_attempt_ms"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		oh.RecoveryVaultQuery(caller),
		oh.Query(`SELECT last_attempt_ms FROM recovery_attempts WHERE user_id = ?`, caller),
	}, []interface{}{&vaults, &attempts}); err != nil {
		oh.AckDBError("recovery.unlock: lookup failed", err)
		return
	}
	if len(vaults) == 0 {
		oh.AckReason("NOT_FOUND", "no_vault", false, nil)
		return
	}
	vault := vaults[0]
	if vault.ConfirmedAt == nil {
		oh.AckReason("CONFLICT", "recovery_vault_unconfirmed", false, nil)
		return
	}
	storedHash, ok := oh.DecodeB64(vault.VerifierHash, 32)
	if !ok {
		oh.AckChainLoadError("recovery.unlock", &oh.CorruptChainError{Msg: "stored verifier_hash is not 32 bytes"})
		return
	}

	now := oh.NowMillis()
	if len(attempts) > 0 {
		if since := now - attempts[0].LastAttemptMs; since < throttleMs {
			throttled(throttleMs - since)
			return
		}
	}
	// Claim the slot. The row's last attempt moves to now only if it is at
	// least 10 seconds old; zero rows means another attempt took the slot
	// between the read above and this write.
	claimed, err := oh.DBExecuteV2(
		`INSERT INTO recovery_attempts (user_id, failures, last_attempt_ms, last_alert_ms)
		 VALUES (?, 0, ?, 0)
		 ON CONFLICT(user_id) DO UPDATE SET last_attempt_ms = excluded.last_attempt_ms
		 WHERE recovery_attempts.last_attempt_ms <= ?`,
		[]interface{}{caller, now, now - throttleMs},
	)
	if err != nil {
		oh.AckDBError("recovery.unlock: attempt record failed", err)
		return
	}
	if claimed == 0 {
		throttled(throttleMs)
		return
	}

	if oh.BytesEqual(oh.SHA256(verifier), storedHash) {
		oh.AckOk(map[string]interface{}{
			"vault":        vault.Vault,
			"nonce":        vault.Nonce,
			"kdf_params":   vault.KdfParamsJSON(),
			"recovery_pub": vault.RecoveryPub,
		})
		return
	}

	// A miss: counted always, alerted at most hourly. The alert claim is its
	// own conditional write for the same reason as the slot, and the alert's
	// event is in the same commit, written only if THIS miss claimed the
	// alert. Its count is read by the database in that commit, so it is
	// always the integer the row holds after this miss — never absent, never
	// a number the function guessed (the event used to carry `failures: null`
	// when a separate read-back failed).
	events := []oh.AccountEvent{{
		Type:     "recovery.unlock_failed",
		DataSQL:  `(SELECT json_object('failures', failures) FROM recovery_attempts WHERE user_id = ?)`,
		DataArgs: []interface{}{caller},
		IDs:      map[string]string{},
	}}
	alerted := `EXISTS (SELECT 1 FROM recovery_attempts WHERE user_id = ? AND last_alert_ms = ?)`
	ops := []oh.DBOp{
		oh.Exec(`UPDATE recovery_attempts SET failures = failures + 1 WHERE user_id = ?`, caller),
		oh.Exec(
			`UPDATE recovery_attempts SET last_alert_ms = ? WHERE user_id = ? AND last_alert_ms <= ?`,
			now, caller, now-alertEveryMs,
		),
	}
	ops = append(ops, oh.AccountEventsOps(caller, events, alerted, caller, now)...)
	result, err := oh.DBTransaction(ops)
	if err != nil {
		// The words were wrong, but the count did not land — and the count is
		// what the owner is alerted with. Surfaced, not answered as a miss.
		oh.AckDBError("recovery.unlock: failure record failed", err)
		return
	}
	if result.At(1).RowsAffected == 1 {
		oh.WakeAccountEvents(caller, events, result.At(len(ops)-1))
		// Wrong words: no device is named (the caller is whoever typed them).
		oh.PushSecurityAlert(caller, "")
	}
	oh.AckError("RECOVERY_WORDS_WRONG", "the recovery words are wrong", false)
}

// throttled answers an attempt inside another's 10 seconds: retryable, with
// how long to wait. Not a failure — nothing was compared.
func throttled(retryAfterMs int64) {
	oh.AckErrorWithDetails("RATE_LIMITED", "one recovery attempt per 10 seconds", true,
		map[string]interface{}{"retry_after_ms": retryAfterMs})
}
