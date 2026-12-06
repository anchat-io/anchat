package oramahost

import (
	"encoding/hex"
	"time"
)

// INTRO TOKENS: WHAT THE TWO FUNCTIONS THAT TOUCH THEM SHARE.
//
// A first contact deposits through an INTRO door, and pays with an intro
// token: a VOPRF output (RFC 9497, ristretto255-SHA512) the account was issued
// blind (`intro.issue`), so the redemption (`mailbox.deposit`) cannot be
// linked to the issuance. The VOPRF itself is `serverless/introvoprf` (its own
// module, so only `intro-issue` and `mailbox-deposit` change build when it
// does); this file holds what is configuration and calendar: the key epoch,
// the seed's secret, the daily budget, a token's uses.

// IntroSeedSecret names the function secret the monthly keys are derived from:
// 32 bytes as 64 hex characters. THE OPERATOR SETS IT (`secrets:generate` draws
// it, `secrets:sync` sets it), never this code.
const IntroSeedSecret = "INTRO_OPRF_SEED"

// The reasons of a NAMESPACE_MISCONFIGURED intro call: no seed, and a seed that
// is not 64 hex characters. Two facts; both retryable (a queued call waits for
// the owner to set it right).
const (
	ReasonIntroSeedMissing   = "intro_seed_missing"
	ReasonIntroSeedMalformed = "intro_seed_malformed"
)

// IntroSeed reads the namespace's seed. reason is "" when it is there and well
// formed, else ReasonIntroSeedMissing or ReasonIntroSeedMalformed.
func IntroSeed() (seed []byte, reason string) {
	// Named as a literal, not IntroSeedSecret: secrets:sync and the deploy guard
	// find the secrets a function reads by the name literal in its GetSecret
	// calls (scripts/infisical-lib.cjs READ_SECRET). The tests set the secret through
	// the constant, so the two cannot drift apart.
	raw := GetSecret("INTRO_OPRF_SEED")
	if raw == "" {
		return nil, ReasonIntroSeedMissing
	}
	if len(raw) != 64 {
		return nil, ReasonIntroSeedMalformed
	}
	seed, err := hex.DecodeString(raw)
	if err != nil {
		return nil, ReasonIntroSeedMalformed
	}
	return seed, ""
}

// AckIntroSeedRefusal answers a call that needs the seed and has none fit to
// use (IntroSeed's reason). Retryable.
func AckIntroSeedRefusal(reason string) {
	AckReason("NAMESPACE_MISCONFIGURED", reason, true, nil)
}

// IntroKeyEpoch is the key epoch at `ms`: the UTC calendar month as YYYYMM.
// Rotation is monthly by construction.
func IntroKeyEpoch(ms int64) uint32 {
	t := time.UnixMilli(ms).UTC()
	return uint32(t.Year()*100 + int(t.Month()))
}

// PreviousIntroKeyEpoch is the month before `epoch` (YYYYMM).
func PreviousIntroKeyEpoch(epoch uint32) uint32 {
	year, month := epoch/100, epoch%100
	if month == 1 {
		return (year-1)*100 + 12
	}
	return year*100 + month - 1
}

// IntroRedeemableEpoch reports whether a token of `epoch` may be redeemed at
// `ms`: issued this month or the last, so a token drawn on the 31st still
// works on the 1st.
func IntroRedeemableEpoch(epoch uint32, ms int64) bool {
	now := IntroKeyEpoch(ms)
	return epoch == now || epoch == PreviousIntroKeyEpoch(now)
}

// The intro token budget per UTC day: what EACH DEVICE of an
// account may be issued, by tier, a device linked during the day
// included. The account is capped at this × WireMaxDevicesPerAccount over all
// its devices' rows of the day, removed devices included (intro-issue's
// perDeviceRule). Configuration, in one place.
const (
	IntroTokensPerDayFree = 20
	IntroTokensPerDayPaid = 60
)

// IntroTokensPerDay is one device's day's budget of a tier as ResolveTierStrict names
// it (FREE, PREMIUM, VIP).
func IntroTokensPerDay(tier string) int {
	if TierRank(tier) > 0 {
		return IntroTokensPerDayPaid
	}
	return IntroTokensPerDayFree
}

// IntroTokenMaxUses is how many deposits one token pays for (spec D6): one to
// each device of the recipient account, all through the SAME intro door.
const IntroTokenMaxUses = WireMaxDevicesPerAccount

// IntroTokenWindowMin is how long after its first use a token's other uses may
// come, in minutes.
const IntroTokenWindowMin = 10

// UTCDay is the UTC day number of a unix minute.
func UTCDay(minute int64) int64 { return minute / 1440 }

// SecondsToNextUTCDay is how long from `ms` until the next UTC day begins, at
// least 1.
func SecondsToNextUTCDay(ms int64) int {
	next := (ms/86400000 + 1) * 86400000
	secs := int((next - ms + 999) / 1000)
	if secs < 1 {
		return 1
	}
	return secs
}
