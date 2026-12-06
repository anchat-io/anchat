// tier-cert-issue — handler for the `tier.cert-issue` op.
//
// A private group has no server row, so the server can no longer enforce what
// a tier allows in it (a Free group's 5 members, paid admins, screenshot
// protection). The rule becomes a chain rule every member checks, and a member
// needs proof of a tier that does not depend on anyone being online. This is
// that proof: the caller's tier as the server reads it now (ResolveTierStrict,
// the one rule every other gate uses), signed for 7 days under the namespace's
// tier key. The server learns nothing new (the tier is already visible to the
// account's contacts) and writes nothing: a read, so no idempotency record.
//
// THE BYTES ("The bytes, pinned"):
//
//	M    = canonicalBytes(["anchat-tier-cert-v1", suite, user_id, tier, valid_from, valid_until])
//	cert = base64url-no-padding( M ‖ Ed25519(seed, M) )
//
// suite is the decimal string of the current suite id; the two times are
// ISO-8601 UTC with milliseconds and valid_until = valid_from + 7 days exactly.
// The signature covers M directly: the label is inside M, so no extra prefix.
//
// THE KEY: an Ed25519 key from the random 32-byte function secret
// TIER_CERT_SEED (64 hex). The owner sets it, never us (scripts/tier-keys.mjs
// prints the public half for the config overlay's keys/tierKeys.json and never the seed). A
// certificate from another key is refused by every member by the pin, so a
// per-user or per-call key is useless to a forger.
package main

import (
	oh "anchat/serverless/oramahost"
)

const (
	certSuite = oh.TierCertSuite
	certLife  = oh.TierCertLife
	certTime  = oh.TierCertTime

	reasonSeedMissing   = oh.ReasonTierSeedMissing
	reasonSeedMalformed = oh.ReasonTierSeedMalformed
)

type request struct{}

// tierSeed reads the namespace's tier key seed: 64 hex characters or a reason.
func tierSeed() ([]byte, string) {
	// Named as a literal: secrets:sync and the deploy guard find the secrets a
	// function reads by the name literal in its GetSecret call.
	return oh.TierCertSeedOf(oh.GetSecret("TIER_CERT_SEED"))
}

// signedBytes is M (the bytes live in oramahost, shared with door-profile).
func signedBytes(userID, tier, validFrom, validUntil string) []byte {
	return oh.TierCertBytes(userID, tier, validFrom, validUntil)
}

// issue is the certificate string for the account at `nowMs` under `seed`.
func issue(seed []byte, userID, tier string, nowMs int64) (cert, validUntil string) {
	return oh.IssueTierCert(seed, userID, tier, nowMs)
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// The tier is read strictly: a failed read is said, retryable, never FREE
	// (a Free certificate for a paid account would cap its groups at 5).
	tier, ok := oh.ResolveTierStrict(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the caller's tier", true)
		return
	}
	if tier != "FREE" && tier != "PREMIUM" && tier != "VIP" {
		oh.LogError("tier-cert-issue: step:tier unknown value")
		oh.AckError("SERVER_ERROR", "the caller's tier is not one a certificate names", false)
		return
	}
	seed, reason := tierSeed()
	if reason != "" {
		oh.AckReason("NAMESPACE_MISCONFIGURED", reason, true, nil)
		return
	}
	cert, validUntil := issue(seed, caller, tier, oh.NowMillis())
	oh.AckOk(map[string]interface{}{"cert": cert, "valid_until": validUntil})
}
