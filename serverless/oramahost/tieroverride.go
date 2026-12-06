package oramahost

// THE TEST TIER (migration 0311).
//
// The development build's "Tier for testing" row sets the tier the account has,
// whatever its entitlement lines and its NFT say: a FREE test tier is FREE beside
// an App Store VIP line. It is a `tier_overrides` row, written by ONE function,
// serverless/subscription-tier-switch, which exists on the development namespace alone
// (serverless/development-only.json, held by the deploy and the guard). On every other
// namespace the table is empty and every read below answers what it answered
// before the table existed: the deciding row is a line, and the tier is the max of
// it and the NFT. tests/specs/tier-override.test.ts holds that no other function
// writes the table, and runs these statements on a real SQLite.
//
// The tier is decided in ONE order, here: a test tier that holds first, then the
// granting lines by tier, a lifetime line, the furthest expiry. Every tier read
// that resolves an account (ResolveTier, ResolveTierStrict, ResolveTiersStrict,
// ResolveTiersForUsers) asks it; the lines themselves are never read differently
// (SubscriptionGrantsSQL), and the stacking of a payment or a gift never sees a
// test tier: it is no line.

// TierOverrideHoldsSQL is "this tier_overrides row decides the tier now": it
// names a tier and, for PREMIUM or VIP, its end has not passed. Columns
// unqualified, as SubscriptionGrantsSQL's.
const TierOverrideHoldsSQL = `(tier IS NOT NULL AND (until IS NULL OR until > datetime('now')))`

// TierOverrideEndedUnannouncedSQL is "this row's PREMIUM or VIP test tier has
// ended by time, and that end has not been announced": its `until` has passed
// (TierOverrideHoldsSQL is false for it from then on) and `ended_announced_until`
// names another end, or none. serverless/subscription-expiry-reminders announces
// it as it does an entitlement line that stopped granting, and sets
// `ended_announced_until = until` in the same commit; a later switch writes a new
// `until`, so its end is announced afresh. A FREE or cleared row has no end (its
// switch announced it). Columns unqualified, as TierOverrideHoldsSQL's.
const TierOverrideEndedUnannouncedSQL = `(tier IS NOT NULL AND until IS NOT NULL AND until <= datetime('now')
	AND (ended_announced_until IS NULL OR ended_announced_until <> until))`

// DecidingTierSQL selects the row that decides one account's tier (args: the
// user, the user): its tier, and `override` 1 when it is the account's test tier,
// 0 when it is an entitlement line. No row: neither holds.
const DecidingTierSQL = `SELECT tier, override FROM (
		   SELECT tier, 1 AS override, until AS expires_at FROM tier_overrides
		    WHERE user_id = ? AND ` + TierOverrideHoldsSQL + `
		   UNION ALL
		   SELECT tier, 0 AS override, expires_at FROM subscriptions
		    WHERE user_id = ? AND ` + SubscriptionGrantsSQL + `)
		 ORDER BY override DESC, CASE tier WHEN 'VIP' THEN 2 WHEN 'PREMIUM' THEN 1 ELSE 0 END DESC,
		          (expires_at IS NULL) DESC, expires_at DESC LIMIT 1`

// decidingRow is a row of DecidingTierSQL.
type decidingRow struct {
	Tier     string `json:"tier"`
	Override int    `json:"override"`
}

// tierOf is the account's tier from its NFT tier and the row that decides: a
// test tier is the tier, whatever the NFT; a line counts beside the NFT.
func (r *decidingRow) tierOf(nft string) string {
	if r == nil {
		return DecideTier(nft, "", "")
	}
	if r.Override == 1 {
		return DecideTier(nft, "", r.Tier)
	}
	return DecideTier(nft, r.Tier, "")
}

// DecideTier is the tier of an account whose NFT grants `nft`, whose deciding
// granting line is of tier `line` ("" none) and whose test tier is `override`
// ("" none): the test tier when there is one, lower than the line or the NFT
// included; else the higher of the line and the NFT, FREE when neither grants.
func DecideTier(nft, line, override string) string {
	if override != "" {
		return MaxTier("", override)
	}
	return MaxTier(nft, line)
}
