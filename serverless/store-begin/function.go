// store-begin — handler for the `store.begin` op.
//
// Before an App Store or Google Play purchase the app asks for a binding
// reference: a random UUID the server mints (store_purchase_intents, migration
// 0197) and the app hands to the store as Apple's appAccountToken / Google's
// obfuscatedAccountId. It names nothing; it is the only link the stores hold to
// an AnChat account, and store-claim / store-sync bind the purchase that
// carries it to the account that minted it (oramahost/storeline.go).
//
// The product must be one AnChat sells in this namespace (Apple
// `<bundle id>.<premium|vip>.<1m|6m|1y>`, Google `<premium|vip>:<p1m|p6m|p1y>`
// and `premium:p6m-v2`, Premium 6 months on the production app: oramahost GoogleProduct).
// Refused:
//   - ALREADY_ENTITLED: a granting, auto-renewing line from the OTHER store
//     covers this tier or a higher one (App Store 3.1.2(b): no inadvertent
//     double subscription). A change on the same store is the store's to make
//     on the same subscription and is not refused;
//   - RATE_LIMITED: 20 unconsumed references minted in 24 hours;
//   - NAMESPACE_MISCONFIGURED (retryable): the store's secrets are not set.
//
// The request is not a write the outbox queues: a purchase is online by nature.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	Store     string `json:"store"`
	ProductID string `json:"product_id"`
}

const (
	refLifeMs     = int64(14 * 24 * 60 * 60 * 1000)
	refsPerDay    = 20
	refWindowMs   = int64(24 * 60 * 60 * 1000)
	refRetryAfter = 3600
)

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
	var tier, otherSource string
	switch req.Store {
	case "apple":
		cfg, configured := oh.AppleConfigured()
		if !configured {
			oh.AckReason("NAMESPACE_MISCONFIGURED", "store_apple_unconfigured", true, nil)
			return
		}
		t, _, known := oh.AppleProduct(cfg.BundleID, req.ProductID)
		if !known {
			oh.AckReason("VALIDATION_FAILED", "unknown_product", false, nil)
			return
		}
		tier, otherSource = t, oh.SourceGoogle
	case "google":
		_, configured, err := oh.GoogleConfigured()
		if err != nil {
			oh.LogError("store-begin: " + err.Error())
		}
		if !configured {
			oh.AckReason("NAMESPACE_MISCONFIGURED", "store_google_unconfigured", true, nil)
			return
		}
		t, _, known := oh.GoogleProduct(req.ProductID)
		if !known {
			oh.AckReason("VALIDATION_FAILED", "unknown_product", false, nil)
			return
		}
		tier, otherSource = t, oh.SourceApple
	default:
		oh.AckReason("VALIDATION_FAILED", "unknown_store", false, nil)
		return
	}

	now := oh.NowMillis()
	var held []struct {
		Tier string `json:"tier"`
	}
	if !oh.DBQueryInto(`SELECT tier FROM subscriptions
		 WHERE user_id = ? AND source = ? AND auto_renew = 1 AND `+oh.SubscriptionGrantsSQL,
		[]interface{}{caller, otherSource}, &held) {
		oh.AckError("STORAGE_ERROR", "could not read the account's subscriptions", true)
		return
	}
	for _, h := range held {
		if oh.TierRank(h.Tier) >= oh.TierRank(tier) {
			oh.AckErrorWithDetails("ALREADY_ENTITLED", "a subscription from the other store already covers this plan", false,
				map[string]interface{}{"store": oh.StoreOfSource(otherSource), "tier": h.Tier})
			return
		}
	}
	var open []struct {
		N int `json:"n"`
	}
	if !oh.DBQueryInto(`SELECT COUNT(*) AS n FROM store_purchase_intents
		 WHERE user_id = ? AND created_at > ? AND consumed_store_hash IS NULL`,
		[]interface{}{caller, now - refWindowMs}, &open) || len(open) != 1 {
		oh.AckError("STORAGE_ERROR", "could not read the account's references", true)
		return
	}
	if open[0].N >= refsPerDay {
		oh.AckErrorWithDetails("RATE_LIMITED", "too many purchases started today", true,
			map[string]interface{}{"retry_after": refRetryAfter})
		return
	}
	ref, err := oh.NewStoreRef()
	if err != nil {
		oh.LogError("store-begin: no randomness: " + err.Error())
		oh.AckError("SERVER_ERROR", "could not mint a reference", true)
		return
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(
		`INSERT INTO store_purchase_intents (ref, user_id, store, product_id, created_at, expires_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
		ref, caller, req.Store, req.ProductID, now, now+refLifeMs,
	)}); err != nil {
		oh.AckDBError("store-begin: the reference could not be written", err)
		return
	}
	oh.LogInfo("store-begin: " + req.Store + " " + req.ProductID + " ref " + oh.RedactID(ref))
	oh.AckOk(map[string]interface{}{"ref": ref, "expires_at": oh.SQLiteTime(now + refLifeMs)})
}
