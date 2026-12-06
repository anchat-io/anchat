// store-claim — handler for the `store.claim` op.
//
// The app bought (or restored) a subscription and names it: Apple's
// transaction id, or Google's purchase token. The server believes nothing the
// app says about it: it asks Apple (App Store Server API, Get All Subscription
// Statuses) or Google (subscriptionsv2.get) itself, with the namespace's
// credentials, and writes what the store answered — the line, bound to an
// account by the rules of oramahost/storeline.go (the caller, unless the
// purchase is another account's), its `subscription.updated` event and the
// tier announcement, in one commit (CommitStoreLine). A Google purchase is
// acknowledged by the server after the commit.
//
// The answer names the line (`outcome`: bound or refreshed); every device
// learns the line itself by the event. The app finishes the store transaction
// only after an ok answer or a final refusal (the client contract):
// unfinished, the store delivers it again and the app claims again.
//
// Apple answers for every subscription of the customer who made the
// transaction, so a claim writes each of them (one group: normally one).
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	Store         string `json:"store"`
	TransactionID string `json:"transaction_id"`
	PurchaseToken string `json:"purchase_token"`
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
	var lines []oh.StoreLine
	var google *oh.GoogleConfig
	switch req.Store {
	case "apple":
		if !oh.ValidAppleTransactionID(req.TransactionID) || req.PurchaseToken != "" {
			oh.AckReason("VALIDATION_FAILED", "transaction_id_malformed", false, nil)
			return
		}
		cfg, configured := oh.AppleConfigured()
		if !configured {
			oh.AckReason("NAMESPACE_MISCONFIGURED", "store_apple_unconfigured", true, nil)
			return
		}
		found, err := oh.AppleLines(cfg, req.TransactionID)
		if err != nil {
			oh.AckStoreError("apple", err)
			return
		}
		lines = found
	case "google":
		if !oh.ValidGooglePurchaseToken(req.PurchaseToken) || req.TransactionID != "" {
			oh.AckReason("VALIDATION_FAILED", "purchase_token_malformed", false, nil)
			return
		}
		cfg, configured, err := oh.GoogleConfigured()
		if err != nil {
			oh.LogError("store-claim: " + err.Error())
		}
		if !configured {
			oh.AckReason("NAMESPACE_MISCONFIGURED", "store_google_unconfigured", true, nil)
			return
		}
		l, err := oh.GoogleLineOf(cfg, req.PurchaseToken)
		if err != nil {
			oh.AckStoreError("google", err)
			return
		}
		lines, google = []oh.StoreLine{l}, &cfg
	default:
		oh.AckReason("VALIDATION_FAILED", "unknown_store", false, nil)
		return
	}

	// The answer names the line that decides: the highest tier that grants,
	// else the first.
	var best *oh.StoreCommit
	var bestLine oh.StoreLine
	now := oh.NowMillis()
	for _, l := range lines {
		c, err := oh.CommitStoreLine(caller, l, google)
		if err != nil {
			oh.AckStoreError(req.Store, err)
			return
		}
		if best == nil || (l.Grants(now) && (!bestLine.Grants(now) || oh.TierRank(l.Tier) > oh.TierRank(bestLine.Tier))) {
			cc := c
			best, bestLine = &cc, l
		}
	}
	oh.LogInfo("store-claim: " + req.Store + " " + best.Outcome + " " + best.SubscriptionID + " " + bestLine.State)
	oh.AckOk(map[string]interface{}{
		"subscription_id": best.SubscriptionID,
		"tier":            bestLine.Tier,
		"state":           bestLine.State,
		"access_until":    oh.SQLiteTime(bestLine.AccessUntil),
		"outcome":         best.Outcome,
	})
}
