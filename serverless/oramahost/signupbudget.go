package oramahost

// THE SIGNUP BUDGET.
//
// `user.create` makes an account for any signed-in wallet, and a wallet is a
// keypair anyone can mint. The namespace's one cap (a hundred an hour) was
// therefore a lever: a hundred fresh keypairs an hour spent it, and every real
// signup was refused `RATE_LIMITED` for as long as the script ran.
//
// The cap is split by what the gateway says of the caller's device NOW
// (GetCallerAttestationVerdict), read at the call — the app
// attests the session before its first call (WalletAuthService `attest`):
//
//   - ADMITTED: the genuine app on a genuine device, as the namespace's policy
//     admits it. Its own bucket, ten times the other: a script without the app
//     cannot spend it.
//   - everything else (no attestation, one the policy refuses, a namespace that
//     attests nothing): the old bucket. A script spends only this one.
//
// So the lever is gone wherever attestation runs (mode monitor or enforce):
// what a script exhausts is the unattested bucket alone. Where the namespace
// attests nothing, every signup is unattested and the old lever stands — the
// per-source limit that would end it there belongs at the gateway, and an attacker with genuine devices is bounded only by the
// admitted bucket itself (the platform's per-install attestation).
//
// "Could not tell" is not "not attested": a verdict the gateway could not give
// now refuses the signup retryably, never charges it to either bucket.
//
// The windows are the lookup budget's (userlookups.go): one row per signup
// under the bucket's key, counted and recorded in one statement. The rows name
// no account. Starting values, configuration, not protocol.
const (
	// SignupsPerHour: unattested signups the namespace takes in any rolling hour.
	SignupsPerHour = 100
	signupsPerDay  = 1000
	// AttestedSignupsPerHour: admitted signups in any rolling hour.
	AttestedSignupsPerHour = 1000
	attestedSignupsPerDay  = 10000
)

// ReasonSignupCap — the reason of a RATE_LIMITED `user.create`, with
// `retry_after` (seconds). The bucket is not named: it says nothing a caller
// can act on.
const ReasonSignupCap = "signup_cap"

// The bucket keys: no user id spells them (ids are UUIDs).
const (
	signupAdmittedKey   = "signup:admitted"
	signupUnattestedKey = "signup:unattested"
)

// signupBucket is the key and the figures of the bucket a verdict spends.
func signupBucket(verdict string) (key string, hour, day int) {
	if verdict == VerdictAdmitted {
		return signupAdmittedKey, AttestedSignupsPerHour, attestedSignupsPerDay
	}
	return signupUnattestedKey, SignupsPerHour, signupsPerDay
}

// AckSignupBudgetSpent charges one new account to the bucket the caller's
// attestation verdict names, and reports true when it may be created; otherwise
// it has answered. Call it after the resume (a wallet that has an account makes
// none) and before the commit.
func AckSignupBudgetSpent() bool {
	verdict, err := GetCallerAttestationVerdict()
	if err != nil {
		LogError("user-create: " + err.Error())
		AckError("SERVER_ERROR", "the gateway's attestation verdict could not be read", false)
		return false
	}
	if verdict.Verdict == VerdictUnavailable {
		AckError("SERVICE_UNAVAILABLE", "the gateway could not judge the attestation now", true)
		return false
	}
	key, hour, day := signupBucket(verdict.Verdict)
	now := NowMillis()
	retryAfter, allowed, err := spendBudget(key, userLookupSpendSQL, SignupSpendOp(verdict.Verdict, now).Args,
		userLookupHourLimitRow, []interface{}{hour}, day, now)
	return ackBudget("user-create: step:budget_failed", ReasonSignupCap, retryAfter, allowed, err)
}

// SignupSpendOp is the statement that charges one signup to the bucket of
// `verdict` at `nowMs`: the lookup budget's count-and-record (userlookups.go),
// under the bucket's key and figures.
func SignupSpendOp(verdict string, nowMs int64) DBOp {
	key, hour, day := signupBucket(verdict)
	return Exec(userLookupSpendSQL, key, nowMs, key, nowMs-userLookupHourMs, hour, key, nowMs-userLookupDayMs, day)
}
