// subscription-crypto-quote — handler for the `subscription.crypto-quote` op: the price of a plan in crypto, for the APK.
//
// The APK (`direct` channel, never a store build) pays for Premium or VIP from
// AnChat's own wallet, in USDC, SOL or ANCHAT on Solana mainnet. This call fixes
// what one payment must be: the exact amount of the asset, to the one receiving
// address, from the account's own wallet, within 10 minutes. It writes the quote
// (crypto_quotes, migration 0318) and answers it; `subscription-crypto-confirm`
// credits a transaction against it and nothing else (oramahost/cryptopay.go).
//
// The price: USDC is the list price (oh.SubscriptionPriceUSD) to the cent; SOL
// and ANCHAT are the list price at the live Jupiter price of this moment, ANCHAT
// 20 % off (oh.AnchatDiscount), rounded up to the asset's smallest unit. A price
// the feed cannot give is PRICE_UNAVAILABLE (retryable), never a guess.
//
// The recipient: the receiving address the namespace holds now (the secret
// CRYPTO_TREASURY_WALLET, which the owner sets and may change), recorded on the
// quote and answered: the app pays the address its quote names, and the confirm
// judges against the same record. Missing or not a Solana address:
// NAMESPACE_MISCONFIGURED (retryable), as the store secrets are. The confirm
// reads the payment on the chain through HELIUS_API_KEY, so a namespace without
// it is refused a quote too (helius_api_key_missing): nobody is asked to pay
// what could not be confirmed.
//
// The payer: the account's Solana identity, the address the caller's session
// signed in with (the sign-in challenge proves it; RequireFinishedCaller read
// the account through it). The app sends from that address; the confirm
// credits nothing another address paid.
//
// Refused, each by its own name:
//   - VALIDATION_FAILED: an unknown tier, period or currency;
//   - CONFLICT `lifetime` / `would_downgrade`: the account holds a lifetime tier,
//     or VIP time a Premium payment would not add to (the stacking rule of
//     payments and gifts, oramahost/subscriptionstack.go);
//   - ALREADY_ENTITLED: a renewing App Store or Google Play line already covers
//     this tier or a higher one (the store renews it; paying here too is paying
//     twice);
//   - RATE_LIMITED: 5 quotes still open in the last 90 minutes;
//   - PRICE_UNAVAILABLE (retryable): the price feed did not answer usably.
//
// An online call, not an outbox write: a price is live by nature, and what the
// payment buys (the line) reaches every device by sync, never from an answer.
package main

import (
	"strconv"

	oh "anchat/serverless/oramahost"
)

type request struct {
	Tier     string `json:"tier"`
	Period   string `json:"period"`
	Currency string `json:"currency"`
}

const (
	openQuotesAllowed = 5
	rateRetryAfterSec = 600
	// An OPEN quote past its 90 minutes is expired and read as such; its row
	// goes a day later. PAID and REFUSED rows stay (support reads them).
	expiredRowLifeMs = int64(24 * 60 * 60 * 1000)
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
	asset, known := oh.CryptoAssetOf(req.Currency)
	if !known {
		oh.AckReason("VALIDATION_FAILED", "unknown_currency", false, nil)
		return
	}
	if _, priced := oh.SubscriptionPriceUSD(req.Tier, req.Period); !priced {
		oh.AckReason("VALIDATION_FAILED", "unknown_plan", false, nil)
		return
	}
	// The account's Solana identity: the address this session signed in with,
	// which RequireFinishedCaller just read the account by.
	payer := oh.GetCallerJwtSubject()
	if _, canon := oh.CanonicalSolanaKey(payer); !canon {
		oh.LogError("subscription-crypto-quote: the caller's identity is not a Solana key")
		oh.AckError("SERVER_ERROR", "the account's identity is not a Solana address", false)
		return
	}

	recipient, configured := oh.CryptoTreasuryConfigured()
	if !configured {
		oh.AckReason("NAMESPACE_MISCONFIGURED", oh.ReasonCryptoTreasuryUnconfigured, true, nil)
		return
	}
	// The confirm's chain read (subscription-crypto-confirm, oh.SolanaRPCURL).
	if _, missing := oh.HeliusAPIKey(); missing != "" {
		oh.AckMisconfigured(missing)
		return
	}

	active, readOK := oh.ReadActiveSubscription(caller)
	if !readOK {
		oh.AckError("STORAGE_ERROR", "could not read the account's subscription", true)
		return
	}
	switch oh.StackConflict(active, req.Tier) {
	case oh.StackLifetime:
		oh.AckReason("CONFLICT", "lifetime", false, nil)
		return
	case oh.StackDowngrade:
		oh.AckReason("CONFLICT", "would_downgrade", false, nil)
		return
	}
	var renewing []struct {
		Tier   string `json:"tier"`
		Source string `json:"source"`
	}
	if !oh.DBQueryInto(`SELECT tier, source FROM subscriptions
		 WHERE user_id = ? AND source IN ('APPLE', 'GOOGLE') AND auto_renew = 1 AND `+oh.SubscriptionGrantsSQL,
		[]interface{}{caller}, &renewing) {
		oh.AckError("STORAGE_ERROR", "could not read the account's subscriptions", true)
		return
	}
	for _, r := range renewing {
		if oh.TierRank(r.Tier) >= oh.TierRank(req.Tier) {
			oh.AckErrorWithDetails("ALREADY_ENTITLED", "a renewing store subscription already covers this plan", false,
				map[string]interface{}{"store": oh.StoreOfSource(r.Source), "tier": r.Tier})
			return
		}
	}

	now := oh.NowMillis()
	var open []struct {
		N int `json:"n"`
	}
	if !oh.DBQueryInto(`SELECT COUNT(*) AS n FROM crypto_quotes
		 WHERE user_id = ? AND status = 'OPEN' AND created_at > ?`,
		[]interface{}{caller, now - oh.CryptoQuoteConfirmableMs}, &open) || len(open) != 1 {
		oh.AckError("STORAGE_ERROR", "could not read the account's quotes", true)
		return
	}
	if open[0].N >= openQuotesAllowed {
		oh.AckErrorWithDetails("RATE_LIMITED", "too many prices asked for", true,
			map[string]interface{}{"retry_after": rateRetryAfterSec})
		return
	}

	var tokenUsd float64
	var tokenUsdText interface{} // NULL for USDC
	if req.Currency != "USDC" {
		price, priced := oh.JupiterUsdPrice(oh.CryptoPriceMint(req.Currency))
		if !priced {
			oh.AckReason("PRICE_UNAVAILABLE", "price_feed_unavailable", true, nil)
			return
		}
		tokenUsd = price
		tokenUsdText = strconv.FormatFloat(price, 'g', -1, 64)
	}
	amount, usd, priced := oh.CryptoQuoteAmount(req.Tier, req.Period, req.Currency, tokenUsd)
	if !priced {
		oh.AckReason("PRICE_UNAVAILABLE", "price_out_of_range", true, nil)
		return
	}
	quoteID, err := oh.NewStoreRef()
	if err != nil {
		oh.LogError("subscription-crypto-quote: no randomness: " + err.Error())
		oh.AckError("SERVER_ERROR", "could not mint a quote", true)
		return
	}
	validUntil := now + oh.CryptoQuoteValidMs
	amountText := strconv.FormatUint(amount, 10)
	if _, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(`DELETE FROM crypto_quotes WHERE status = 'OPEN' AND created_at < ?`,
			now-oh.CryptoQuoteConfirmableMs-expiredRowLifeMs),
		oh.Exec(`INSERT INTO crypto_quotes
		    (quote_id, user_id, payer_address, recipient, tier, period, currency, mint, amount_base_units,
		     usd_price, token_usd_price, created_at, valid_until, status)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN')`,
			quoteID, caller, payer, recipient, req.Tier, req.Period, req.Currency, asset.Mint, amountText,
			usd, tokenUsdText, now, validUntil),
	}); err != nil {
		oh.AckDBError("subscription-crypto-quote: the quote could not be written", err)
		return
	}
	oh.LogInfo("subscription-crypto-quote: " + req.Tier + " " + req.Period + " in " + req.Currency +
		", quote " + oh.RedactID(quoteID))
	result := map[string]interface{}{
		"quote_id":          quoteID,
		"tier":              req.Tier,
		"period":            req.Period,
		"currency":          req.Currency,
		"mint":              asset.Mint,
		"decimals":          asset.Decimals,
		"amount_base_units": amountText,
		"usd_price":         usd,
		"recipient":         recipient,
		"payer":             payer,
		"valid_until":       validUntil,
		"confirmable_until": now + oh.CryptoQuoteConfirmableMs,
	}
	if tokenUsdText != nil {
		result["token_usd_price"] = tokenUsdText
	}
	oh.AckOk(result)
}
