// subscription-gift-redeem — handler for the `subscription.gift-redeem` op.
//
// An account enters a gift code (Premium/Subscription) and the server grants
// what the code says: PREMIUM or VIP for 1 month, 6 months or 1 year
// (`gift_codes`, migration 0187). The client names the code and nothing else;
// the tier and the period are the code's.
//
// THE CODE. 16 characters of Crockford base32 (80 bits), sent in their
// canonical form (upper case, no separators; the app canonicalises what was
// typed). The server holds only the SHA-256 hex of that form, so a database
// dump holds no code that works. The plaintext is in this request and nowhere
// else: it is hashed at once and neither stored nor logged.
//
// THE WRITE. One client write keyed
// `gift_<user>_<code hash>`: the redemption row, the code's counter, the
// subscription row (`source = 'GIFT'`, extending an active subscription the way
// a payment does: oramahost/subscriptionstack.go) and its `subscription.created`
// event, with the announcement that the tier moved (`user.tier_changed`), in one commit. What the code allows is read IN that commit as its
// guard, each refusal by its own name: GIFT_CODE_UNKNOWN, GIFT_CODE_REVOKED,
// GIFT_CODE_EXPIRED, GIFT_CODE_ALREADY_REDEEMED (this account), GIFT_CODE_EXHAUSTED.
// The counter rises only while it is below the code's limit, and the guard
// reads it in the commit, so two accounts racing for the last use cannot both
// win: Orama applies commits one after the other and the second finds it used up.
//
// WHAT IS RECORDED. A refusal the guard gives is recorded under the key like an
// answer (a revoked, expired or used-up code stays so). The refusals given
// BEFORE the commit are not: an unknown code (a code the operator creates
// later must not stay refused for the account that tried it early), a code that
// cannot stack on what the account holds (a lifetime tier, or a PREMIUM code on
// a VIP: the VIP may end and the code is then good).
//
// A code redeemed by this account already is answered `deduped` when it is sent
// again (the record of the first redemption), so the app says "already on your
// account"; the first answer a lost reply never delivered reads the same, and
// the tier is on the account either way.
//
// THE BUDGET. Every attempt that reaches the lookup is charged to the account
// (oramahost/giftbudget.go), an unknown code included, after the record is
// looked for so a resend of a made redemption costs nothing: RATE_LIMITED with
// `retry_after`.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"

	oh "anchat/serverless/oramahost"
)

type request struct {
	// Code: the canonical code, 16 characters of the Crockford alphabet.
	Code string `json:"code"`
}

// crockford is the alphabet of a code: digits and letters without I, L, O, U.
const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

const codeLength = 16

// canonicalCode reports whether `c` is a code in canonical form. The app maps
// what a person types onto it (case, separators, O for 0, I and L for 1); the
// server accepts no other spelling, so a code has exactly one hash.
func canonicalCode(c string) bool {
	if len(c) != codeLength {
		return false
	}
	for i := 0; i < len(c); i++ {
		found := false
		for j := 0; j < len(crockford); j++ {
			if c[i] == crockford[j] {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

// hashOf is what the namespace holds of a code: the SHA-256 hex of its
// canonical form, as the admin script made it (scripts/gift-code-lib.cjs).
func hashOf(canonical string) string {
	sum := sha256.Sum256([]byte(canonical))
	return hex.EncodeToString(sum[:])
}

type giftCode struct {
	Tier           string `json:"tier"`
	Period         string `json:"period"`
	MaxRedemptions int    `json:"max_redemptions"`
	RedeemedCount  int    `json:"redeemed_count"`
	ExpiresAt      int64  `json:"expires_at"`
	RevokedAt      *int64 `json:"revoked_at"`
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
	if !canonicalCode(req.Code) {
		// The app canonicalises before it asks: a code in another form is the
		// app's bug, never a code to look up (and never charged).
		oh.AckReason("VALIDATION_FAILED", "gift_code_malformed", false, nil)
		return
	}
	codeHash := hashOf(req.Code)

	// The hash digested, never the code: the record holds nothing that opens it.
	w, done := oh.BeginWrite("subscription.gift-redeem", caller, "gift_"+caller+"_"+codeHash, struct {
		CodeHash string `json:"code_hash"`
	}{codeHash})
	if done {
		return
	}
	if !oh.AckGiftBudgetSpent(caller) {
		return
	}

	var codes []giftCode
	if !oh.DBQueryInto(`SELECT tier, period, max_redemptions, redeemed_count, expires_at, revoked_at
	                     FROM gift_codes WHERE code_hash = ?`, []interface{}{codeHash}, &codes) {
		oh.AckError("STORAGE_ERROR", "could not read the gift code", true)
		return
	}
	if len(codes) == 0 {
		oh.AckError("GIFT_CODE_UNKNOWN", "no such gift code", false)
		return
	}
	code := codes[0]
	days, known := oh.SubscriptionPeriodDays[code.Period]
	if !known {
		// The table's CHECK allows three periods: another is a row this code
		// cannot have written.
		oh.LogError("subscription-gift-redeem: a gift code holds the period " + code.Period)
		oh.AckError("SERVER_ERROR", "the gift code holds a period this function does not know", false)
		return
	}
	now := oh.NowMillis()
	// The same facts the commit's guard reads, in the order it names them, so
	// the common refusal is given before anything is recorded; the commit holds
	// the same against a race.
	var redeemed []struct {
		N int `json:"n"`
	}
	if !oh.DBQueryInto(`SELECT 1 AS n FROM gift_redemptions WHERE code_hash = ? AND user_id = ?`,
		[]interface{}{codeHash, caller}, &redeemed) {
		oh.AckError("STORAGE_ERROR", "could not read the gift redemptions", true)
		return
	}
	switch {
	case code.RevokedAt != nil:
		oh.AckError("GIFT_CODE_REVOKED", "this gift code has been revoked", false)
		return
	case code.ExpiresAt <= now:
		oh.AckError("GIFT_CODE_EXPIRED", "this gift code has expired", false)
		return
	case len(redeemed) > 0:
		oh.AckError("GIFT_CODE_ALREADY_REDEEMED", "this account has redeemed this gift code already", false)
		return
	case code.RedeemedCount >= code.MaxRedemptions:
		oh.AckError("GIFT_CODE_EXHAUSTED", "this gift code has been used up", false)
		return
	}
	active, readOK := oh.ReadActiveSubscription(caller)
	if !readOK {
		oh.AckError("STORAGE_ERROR", "could not read the active subscription", true)
		return
	}
	switch oh.StackConflict(active, code.Tier) {
	case oh.StackLifetime:
		oh.AckError("GIFT_LIFETIME_TIER", "this account holds a lifetime tier: nothing to add", false)
		return
	case oh.StackDowngrade:
		oh.AckError("GIFT_WOULD_DOWNGRADE", "this account holds VIP: a Premium gift would not add to it", false)
		return
	}

	subID := "sub_gift_" + caller + "_" + codeHash[:32]
	nowIso := oh.NowIso()
	home := "user/" + caller + "/account"
	applied := w.Applied()
	w.Commit(oh.Write{
		Home: home,
		// Read once as the commit starts, so a code revoked, expired or used up
		// after the reads above is refused here. Each fact has its own name below.
		Guard: oh.Cond{
			SQL: `EXISTS (SELECT 1 FROM gift_codes WHERE code_hash = ? AND revoked_at IS NULL
			               AND expires_at > ? AND redeemed_count < max_redemptions)
			      AND NOT EXISTS (SELECT 1 FROM gift_redemptions WHERE code_hash = ? AND user_id = ?)`,
			Args: []interface{}{codeHash, now, codeHash, caller},
		},
		Change: []oh.DBOp{
			// First, so the primary key (code, account) is the first constraint
			// the commit can break (Taken below).
			oh.Exec(
				`INSERT INTO gift_redemptions (code_hash, user_id, redeemed_at)
				 SELECT ?, ?, ?
				 WHERE `+applied.SQL,
				append([]interface{}{codeHash, caller, now}, applied.Args...)...,
			),
			// The count rises only while a use is left: the statement itself
			// holds the limit, beside the guard.
			oh.Exec(
				`UPDATE gift_codes SET redeemed_count = redeemed_count + 1
				 WHERE code_hash = ? AND redeemed_count < max_redemptions AND `+applied.SQL,
				append([]interface{}{codeHash}, applied.Args...)...,
			),
			// The expiry is computed where the row is written, so a payment or a
			// second gift landing at once stacks and does not overlap.
			// A gift has no grace: access ends with it.
			oh.Exec(
				`INSERT INTO subscriptions
				    (subscription_id, user_id, tier, source, starts_at, expires_at, access_until, created_at, updated_at)
				 SELECT ?, ?, ?, 'GIFT', ?, e.at, e.at, ?, ?
				 FROM (SELECT `+oh.ExtendedExpirySQL+` AS at) e
				 WHERE `+applied.SQL,
				append([]interface{}{subID, caller, code.Tier, nowIso, nowIso, nowIso, caller, code.Tier, days}, applied.Args...)...,
			),
		},
		// The redemption's key was taken: this account redeemed the code between
		// the read and the commit (another device). Nothing of the write landed.
		Taken: func(change int) bool {
			if change != 0 {
				return false
			}
			oh.AckError("GIFT_CODE_ALREADY_REDEEMED", "this account has redeemed this gift code already", false)
			return true
		},
		// The event a payment's row sends (subscription.created), built from the
		// row as the commit wrote it: the same fields the trial's carries.
		Event: w.EventFrom(home, "subscription.created", oh.SubscriptionEventJSON,
			`FROM subscriptions s WHERE s.subscription_id = ?`, []interface{}{subID},
			map[string]string{"subscription_id": subID, "user_id": caller, "tier": code.Tier, "source": "GIFT"},
			oh.StampServerSeq),
		// The accounts related to this one cached its tier.
		Owe: w.OweTierChanged(home, caller),
	}, oh.Done(map[string]interface{}{
		"subscription_id": subID, "tier": code.Tier, "period": code.Period, "days": days, "source": "GIFT",
	}), oh.RefusedFrom(`CASE
	    WHEN NOT EXISTS (SELECT 1 FROM gift_codes WHERE code_hash = ?)
	      THEN `+oh.RefusalSQL("GIFT_CODE_UNKNOWN", "unknown")+`
	    WHEN EXISTS (SELECT 1 FROM gift_codes WHERE code_hash = ? AND revoked_at IS NOT NULL)
	      THEN `+oh.RefusalSQL("GIFT_CODE_REVOKED", "revoked")+`
	    WHEN EXISTS (SELECT 1 FROM gift_codes WHERE code_hash = ? AND expires_at <= ?)
	      THEN `+oh.RefusalSQL("GIFT_CODE_EXPIRED", "expired")+`
	    WHEN EXISTS (SELECT 1 FROM gift_redemptions WHERE code_hash = ? AND user_id = ?)
	      THEN `+oh.RefusalSQL("GIFT_CODE_ALREADY_REDEEMED", "already_redeemed")+`
	    ELSE `+oh.RefusalSQL("GIFT_CODE_EXHAUSTED", "exhausted")+` END`,
		codeHash, codeHash, codeHash, now, codeHash, caller))
	// The code itself is never logged; its hash is not a code either, but a
	// prefix is all a log line needs to tell two apart.
	oh.LogInfo(fmt.Sprintf("subscription-gift-redeem: %s for %s asked, code %s", code.Tier, code.Period, codeHash[:8]))
}
