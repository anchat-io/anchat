package oramahost

import "encoding/base64"

// THE PROFILE-ROOT ESCROW, AS THE GATEWAY SEES IT (protocol P6; migration 0271 `profile_escrows`).
//
// One row per account: the profile root `K_p` of one epoch, sealed by the account's devices to
// `escrow_kem`, a hybrid X25519 + ML-KEM-768 key derived from the recovery key's seed — the key
// the six recovery words open, with the account seed. Devices hold only its public half
// (certified by `R`, in a sealed account record); the server holds none of it and cannot read
// the row. A seal to one key (`glog_seal.rs`): `suite(1) ‖ eph_x25519(32) ‖ mlkem_ct(1088) ‖
// secretbox`, exactly ProfileEscrowSealedBytes long whatever it holds.
//
// THE ONE WRITER is `profile.publish`, in the SAME commit as every epoch it creates (the first
// publish and every rotation, the lost-epoch publish included), overwriting the row: the escrow
// is a fact of the epoch, so it never moves without one. THE STRICT RULE (no account
// predates the escrow): a chain whose roster commits a
// recovery key must carry an escrow with every publish that creates an epoch; a chain that
// commits to none (an account made without recovery words) has no escrow and may carry none.
// THE ONE READER is `profile.escrow-fetch`, for the account's own active devices.

const (
	// ProfileEscrowSealedBytes is the seal's one size (the group log's index-entry class).
	ProfileEscrowSealedBytes = 1536
	// ProfileEscrowSealedBase64 is that size as standard base64 carries it.
	ProfileEscrowSealedBase64 = 2048
)

// Why a publish's escrow was refused, named in `details.reason`.
const (
	// The publish creates an epoch, the account's chain commits a recovery key, and it carries
	// no escrow.
	ReasonEscrowRequiredForNewEpoch = "escrow_required_for_new_epoch"
	// The publish keeps the stored epoch and carries an escrow: the escrow moves only with the
	// epoch.
	ReasonEscrowNotAllowed = "escrow_not_allowed"
	// The account's chain commits to no recovery key (made without recovery words): there is
	// no escrow key, so there is no escrow.
	ReasonEscrowWithoutRecoveryKey = "escrow_without_recovery_key"
	// The sealed body is not base64, or not exactly ProfileEscrowSealedBytes.
	ReasonEscrowSize = "escrow_size"
	// The sealed body's first byte is not the suite the request names.
	ReasonEscrowSuiteMismatch = "escrow_suite_mismatch"
)

// EscrowRefusal checks an escrow as a request carries it: a known suite (refused BY NAME), base64
// of exactly ProfileEscrowSealedBytes, whose first byte is that suite. "" when it is admissible,
// else the reason. The server can check nothing more and needs to check nothing more: the
// opener's checks are cryptographic.
func EscrowRefusal(suite int, sealed string) string {
	if suite != ProfileSuiteCurrent {
		return ProfileRefusedUnsupportedSuite
	}
	if len(sealed) != ProfileEscrowSealedBase64 {
		return ReasonEscrowSize
	}
	raw, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil || len(raw) != ProfileEscrowSealedBytes {
		return ReasonEscrowSize
	}
	if int(raw[0]) != suite {
		return ReasonEscrowSuiteMismatch
	}
	return ""
}

// EscrowRule is the writer's strict rule: whether a publish that creates
// an epoch (or not) may carry (or omit) an escrow, given whether the account's chain commits a
// recovery key. "" when the request is admissible, else the reason. The chain's `recovery_pub`
// never changes (the chain rule refuses a link that changes it), so this needs no guard of its
// own: the commit's compare-and-set already holds the epoch the decision was made on.
func EscrowRule(createsEpoch, hasRecoveryKey, carries bool) string {
	switch {
	case carries && !hasRecoveryKey:
		return ReasonEscrowWithoutRecoveryKey
	case carries && !createsEpoch:
		return ReasonEscrowNotAllowed
	case !carries && createsEpoch && hasRecoveryKey:
		return ReasonEscrowRequiredForNewEpoch
	}
	return ""
}

// EscrowUpsertOp writes the account's escrow at `epoch`, only where `applied` holds the write
// back from a refused guard. One row per account: a new epoch overwrites it.
func EscrowUpsertOp(applied Cond, userID string, epoch int64, suite int, sealed string) DBOp {
	return Exec(`INSERT INTO profile_escrows (user_id, epoch, suite, sealed)
  SELECT ?, ?, ?, ? WHERE `+applied.SQL+`
  ON CONFLICT(user_id) DO UPDATE SET
    epoch = excluded.epoch, suite = excluded.suite, sealed = excluded.sealed`,
		append([]interface{}{userID, epoch, suite, sealed}, applied.Args...)...)
}

// THE READER'S BUDGET. `profile.escrow-fetch` is read once per recovery; the bound only stops a
// loop. Counted in user_lookups under a key of its own (as the other per-account budgets), and
// deleted with the account (`account-vanish`).
const (
	EscrowFetchPerHour = 30
	escrowFetchPerDay  = 30 * 24
	// ReasonEscrowFetchBudget — the reason of a RATE_LIMITED `profile.escrow-fetch`, with
	// `retry_after` (seconds).
	ReasonEscrowFetchBudget = "escrow_fetch_budget"
)

// EscrowFetchBudgetKey is the account's escrow-read budget in user_lookups. Account ids are
// UUIDs, so no id spells the prefix.
func EscrowFetchBudgetKey(userID string) string { return "escrowfetch:" + userID }

// AckEscrowFetchBudgetSpent charges one read to the account and reports true when it may go on;
// over budget it has answered RATE_LIMITED `escrow_fetch_budget` with `retry_after`, a host
// failure as one.
func AckEscrowFetchBudgetSpent(userID string) bool {
	retryAfter, allowed, err := spendUnits(EscrowFetchBudgetKey(userID), 1, EscrowFetchPerHour, escrowFetchPerDay)
	return ackBudget("profile-escrow-fetch: step:budget_failed", ReasonEscrowFetchBudget, retryAfter, allowed, err)
}
