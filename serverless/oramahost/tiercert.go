package oramahost

// The tier certificate's bytes ("The bytes, pinned"),
// written ONCE for the two functions that sign one: `tier-cert-issue` (the account's
// own, asked for) and `door-profile` (the contact's, handed with the profile so a
// promotion, a transfer or an invite finds the target's certificate without
// anybody being online).
//
//	M    = canonicalBytes(["anchat-tier-cert-v1", suite, user_id, tier, valid_from, valid_until])
//	cert = base64url-no-padding( M ‖ Ed25519(seed, M) )
//
// The seed itself is read by each function with a literal `GetSecret("TIER_CERT_SEED")`
// (secrets:sync finds a function's secrets by that literal), and judged here.

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"time"
)

const (
	TierCertLabel = "anchat-tier-cert-v1"
	// TierCertSuite is CURRENT_SUITE.id (src/data/crypto/v2/cipherSuite.ts).
	TierCertSuite = 1
	// TierCertLife is the whole life, exact: a verifier judges
	// valid_from <= createdAt < valid_until and the spec fixes the length.
	TierCertLife = 7 * 24 * time.Hour
	// TierCertTime is the format of both times: the link's createdAt
	// (Date.prototype.toISOString).
	TierCertTime = "2006-01-02T15:04:05.000Z"

	ReasonTierSeedMissing   = "tier_cert_seed_missing"
	ReasonTierSeedMalformed = "tier_cert_seed_malformed"
)

// TierCertSeedOf judges the secret's raw text: the 32 seed bytes, or the reason.
func TierCertSeedOf(raw string) ([]byte, string) {
	if raw == "" {
		return nil, ReasonTierSeedMissing
	}
	if len(raw) != 64 {
		return nil, ReasonTierSeedMalformed
	}
	seed, err := hex.DecodeString(raw)
	if err != nil {
		return nil, ReasonTierSeedMalformed
	}
	return seed, ""
}

// TierCertBytes is M.
func TierCertBytes(userID, tier, validFrom, validUntil string) []byte {
	return CanonicalBytes(TierCertLabel, TierCertSuite, userID, tier, validFrom, validUntil)
}

// IssueTierCert is the certificate string for the account at `nowMs` under `seed`.
func IssueTierCert(seed []byte, userID, tier string, nowMs int64) (cert, validUntil string) {
	from := time.UnixMilli(nowMs).UTC()
	validFrom := from.Format(TierCertTime)
	validUntil = from.Add(TierCertLife).Format(TierCertTime)
	m := TierCertBytes(userID, tier, validFrom, validUntil)
	sig := ed25519.Sign(ed25519.NewKeyFromSeed(seed), m)
	return base64.RawURLEncoding.EncodeToString(append(m, sig...)), validUntil
}
