package oramahost

// A DEVICE LINK'S RELAY: WHAT ITS FUNCTIONS SHARE.
//
// An existing device shows a QR; a new phone scans it and the two exchange five
// sealed slots through `link.relay` (serverless/link-relay), keyed by a
// rendezvous id and a bearer secret both derived from the QR. Neither phone
// names its account: the existing one opens the rendezvous with no session,
// paying with a blind LINK token (`intro.issue` purpose "link", its own root
// introvoprf.DeriveLinkRoot), and the new phone has no session at all. The rows
// hold the rendezvous id, the hash of the bearer secret, the token's spend hash,
// five opaque 4096-byte blobs and minutes: nothing that names an account, a
// device or an address. Pruned by prune-link-rendezvous.
//
// LOGGING. Steps only: never a rendezvous id, a bearer secret, a blob or a token.

// TokenPurposeLink is the device-link tokens' purpose: one opens one
// rendezvous.
const TokenPurposeLink = "link"

// LinkTokensPerDevicePerDay is what each device may be issued of link tokens a
// UTC day, every tier alike; the account is capped at that × the device limit
// (intro-issue). The links actually made are bounded by the account plane's
// join quota, not by these.
const LinkTokensPerDevicePerDay = 5

// LinkRedeemableEpoch reports whether a link token of `epoch` may open a
// rendezvous at `ms`: issued this month or the last, the intro tokens' rule.
func LinkRedeemableEpoch(epoch uint32, ms int64) bool { return IntroRedeemableEpoch(epoch, ms) }

// The relay's shape. Configuration, in one place.
const (
	// LinkSlotBytes is every slot's blob size: nonce(24) ‖ secretbox of a
	// padded body, so the relay sees five opaque blobs of one size.
	LinkSlotBytes = 4096
	// LinkSlots is the slots of one rendezvous: HELLO, CHALLENGE, REVEAL,
	// GRANT (or abort), DONE.
	LinkSlots = 5
	// LinkRendezvousLifeMs is how long a rendezvous lives after it opened and
	// after each accepted put ("five minutes without the next slot").
	LinkRendezvousLifeMs = 5 * 60 * 1000
	// LinkGetBudget is the most gets one rendezvous answers (the phones poll
	// about once a second).
	LinkGetBudget = 600
	// LinkRvIDHexLen and LinkSecretHexLen are a rendezvous id (16 bytes) and a
	// bearer secret or its hash (32 bytes) in lowercase hex.
	LinkRvIDHexLen   = 32
	LinkSecretHexLen = 64
)

// IsLowerHex reports whether s is exactly n lowercase hex characters.
func IsLowerHex(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
