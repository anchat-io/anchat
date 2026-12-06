package oramahost

// HOW A NEW SUBSCRIPTION STACKS ON THE ONE AN ACCOUNT HOLDS.
//
// A crypto payment (subscription-crypto-confirm) and a redeemed gift code
// (subscription-gift-redeem) both write a new row that EXTENDS what the account
// holds OF THE SAME TIER: the new row's time starts where that tier's time
// ends. The rule is one place so the two cannot drift:
//
//   - the ACTIVE row is the one entitlement-max resolves among the account's
//     own-time lines: the highest tier, a lifetime row (no expiry) first, then
//     the latest expiry; a row counts while it grants (SubscriptionGrantsSQL:
//     access_until not passed — a CRYPTO line 7 days past its expiry, the
//     renewal grace; no other source has one);
//   - a store line (APPLE, GOOGLE) is never stacked on: its time is the
//     store's, renewed by the store. A payment or a gift
//     beside one runs its own time, and the account's tier is the max;
//   - a lifetime tier is never extended (it does not end);
//   - a VIP is never given a PREMIUM on top (a downgrade);
//   - the new row ends `days` after MAX(now, the latest expiry among the
//     account's granting own-time rows OF ITS OWN TIER). A tier never inherits
//     another tier's remaining time (ten years of
//     Premium and one VIP month used to make ten years of VIP). An upgrade
//     starts now; the Premium time left runs on beneath it and grants again
//     when the VIP ends.

// ActiveSubscriptionSQL selects the active own-time row of an account (arg:
// the user): its tier and expires_at. The predicate every tier read uses
// (SubscriptionGrantsSQL), store lines left out.
const ActiveSubscriptionSQL = `SELECT tier, expires_at FROM subscriptions
		 WHERE user_id = ? AND source NOT IN ('APPLE', 'GOOGLE') AND ` + SubscriptionGrantsSQL + `
		 ORDER BY CASE tier WHEN 'VIP' THEN 2 WHEN 'PREMIUM' THEN 1 ELSE 0 END DESC,
		          (expires_at IS NULL) DESC, expires_at DESC LIMIT 1`

// SameTierEndSQL is the latest expiry among the account's granting own-time
// rows of one tier (args: the user, the tier); NULL when it holds none.
const SameTierEndSQL = `SELECT MAX(expires_at) FROM subscriptions
		 WHERE user_id = ? AND tier = ? AND source NOT IN ('APPLE', 'GOOGLE')
		   AND expires_at IS NOT NULL AND ` + SubscriptionGrantsSQL

// ExtendedExpirySQL is the expiry the new row gets, computed where it is
// written so a second grant landing at once stacks on the first and not beside
// it. Args, in order: the user, the new row's tier, the days.
// `datetime('now')` is the base when the account holds nothing of that tier.
const ExtendedExpirySQL = `datetime(MAX(datetime('now'), datetime(COALESCE((` + SameTierEndSQL + `), datetime('now')))), '+' || ? || ' days')`

// ActiveSubscription is the row ActiveSubscriptionSQL selects.
type ActiveSubscription struct {
	Tier      string  `json:"tier"`
	ExpiresAt *string `json:"expires_at"`
}

// ReadActiveSubscription reads the account's active row: nil when it has none.
// ok=false when the read failed — a degraded read would silently compute an
// expiry that drops the account's remaining time, so the caller refuses
// (retryable) and never goes on.
func ReadActiveSubscription(userID string) (active *ActiveSubscription, ok bool) {
	var rows []ActiveSubscription
	if !DBQueryInto(ActiveSubscriptionSQL, []interface{}{userID}, &rows) {
		return nil, false
	}
	if len(rows) == 1 {
		return &rows[0], true
	}
	return nil, true
}

// The reasons a new `tier` cannot stack on the active row.
const (
	StackLifetime  = "lifetime"
	StackDowngrade = "downgrade"
)

// StackConflict is why a new row of `tier` cannot be written on the active row
// (StackLifetime, StackDowngrade), "" when it can.
func StackConflict(active *ActiveSubscription, tier string) string {
	if active == nil {
		return ""
	}
	if active.ExpiresAt == nil {
		return StackLifetime
	}
	if active.Tier == "VIP" && tier == "PREMIUM" {
		return StackDowngrade
	}
	return ""
}

// ExtendedExpiry is the expiry `days` after MAX(now, the latest expiry of the
// account's granting own-time rows of `tier`), computed by the database by the
// same expression a gift writes with (no unix/ISO conversion in WASM). ok=false
// when it could not be computed.
func ExtendedExpiry(userID, tier string, days int) (expiresAt string, ok bool) {
	var rows []struct {
		E string `json:"e"`
	}
	if !DBQueryInto(`SELECT `+ExtendedExpirySQL+` AS e`, []interface{}{userID, tier, days}, &rows) ||
		len(rows) != 1 || rows[0].E == "" {
		return "", false
	}
	return rows[0].E, true
}
