// subscription-crypto-confirm — handler for the `subscription.crypto-confirm`
// op: credits the APK's in-app crypto payment.
//
// The app paid a quote (`subscription-crypto-quote`) from AnChat's own wallet
// and sends the quote's id with the transaction's signature, at once and again
// on every reconnect until it is answered for good (its pending store, in the
// APK's channel code). This reads the transaction from Solana (`confirmed`) and
// credits the quote only when ALL of these hold (oh.JudgeCryptoPayment):
//
//   - it succeeded, and its fee payer is the quote's payer: the account's Solana
//     identity, proven at sign-in (WRONG_PAYER otherwise);
//   - its block time is in the quote's window: from the quote's creation to its
//     10 minutes (PAID_OUTSIDE_QUOTE);
//   - the receiving address THE QUOTE NAMED (its token account for USDC and
//     ANCHAT, derived) got the
//     quoted asset (WRONG_RECIPIENT, WRONG_MINT) and EXACTLY the quoted amount,
//     no unit more or less (AMOUNT_MISMATCH);
//   - the amount left the account's own wallet (WRONG_SOURCE);
//   - the signature was never used: not on a credited quote, not on a quote it
//     was refused for (SIGNATURE_USED; UNIQUE on both tables).
//
// And the quote is the caller's (QUOTE_NOT_FOUND), open (QUOTE_SETTLED,
// QUOTE_REFUSED) and not older than 90 minutes (QUOTE_EXPIRED). A transaction
// the node does not hold yet is TX_NOT_CONFIRMED and a node that does not
// answer RPC_UNAVAILABLE, both retryable: the app asks again.
//
// A refusal on the chain of a transaction the account's wallet DID sign (and
// that moved something: a failed one did not) is final and recorded on the quote (REFUSED, its reason and the signature), for
// support: no refunds, and no second try of that quote. A
// transaction another wallet signed is refused and recorded nowhere: naming a
// stranger's signature must not spend it.
//
// THE CREDIT. One client write (oramahost/clientwrite.go), keyed by the quote:
// the quote marked PAID with the signature, the CRYPTO line (extending the
// account's own time of that tier, as a payment and a gift do; 7 days' grace),
// its `subscription.created` event, and the announcement that the tier moved,
// in one commit. A resend of a credited confirm is answered from its record.
//
// No sweep: the app holds the signature before it asks, and asks again until
// it is answered for good. A payment whose signature the app never received
// (killed mid-send) is found by the app in its wallet's own send journal.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	QuoteID   string `json:"quote_id"`
	Signature string `json:"signature"`
}

type quoteRow struct {
	UserID          string  `json:"user_id"`
	PayerAddress    string  `json:"payer_address"`
	Recipient       string  `json:"recipient"`
	Tier            string  `json:"tier"`
	Period          string  `json:"period"`
	Currency        string  `json:"currency"`
	Mint            string  `json:"mint"`
	AmountBaseUnits string  `json:"amount_base_units"`
	CreatedAt       int64   `json:"created_at"`
	ValidUntil      int64   `json:"valid_until"`
	Status          string  `json:"status"`
	TxSignature     *string `json:"tx_signature"`
	Refusal         *string `json:"refusal"`
}

// The canonical payment period a line records, as the old settlement wrote it.
var periodCanon = map[string]string{"1mo": "MONTH", "6mo": "6_MONTH", "1yr": "YEAR"}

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
	if !oh.IsUUIDv4(req.QuoteID) {
		oh.AckReason("VALIDATION_FAILED", "quote_id_malformed", false, nil)
		return
	}
	// The signature's one spelling: from here nothing reads it
	// as sent.
	sig, canon := oh.CanonicalSolanaSignature(req.Signature)
	if !canon {
		oh.AckReason("VALIDATION_FAILED", "signature_malformed", false, nil)
		return
	}
	w, done := oh.BeginWrite("subscription.crypto-confirm", caller, "crypto_"+req.QuoteID, request{
		QuoteID: req.QuoteID, Signature: sig,
	})
	if done {
		return
	}

	var rows []quoteRow
	if !oh.DBQueryInto(`SELECT user_id, payer_address, recipient, tier, period, currency, mint, amount_base_units,
	                           created_at, valid_until, status, tx_signature, refusal
	                      FROM crypto_quotes WHERE quote_id = ? AND user_id = ?`,
		[]interface{}{req.QuoteID, caller}, &rows) {
		oh.AckError("STORAGE_ERROR", "could not read the quote", true)
		return
	}
	if len(rows) == 0 {
		oh.AckError("QUOTE_NOT_FOUND", "no such quote for this account", false)
		return
	}
	q := rows[0]
	now := oh.NowMillis()
	switch {
	case q.Status == "PAID":
		oh.AckError("QUOTE_SETTLED", "this quote was paid with another transaction", false)
		return
	case q.Status == "REFUSED":
		reason := ""
		if q.Refusal != nil {
			reason = *q.Refusal
		}
		oh.AckErrorWithDetails("QUOTE_REFUSED", "this quote was refused", false,
			map[string]interface{}{"reason": reason})
		return
	case now > q.CreatedAt+oh.CryptoQuoteConfirmableMs:
		oh.AckError("QUOTE_EXPIRED", "this quote has expired", false)
		return
	}
	var used []struct {
		N int `json:"n"`
	}
	if !oh.DBQueryInto(`SELECT 1 AS n FROM crypto_quotes WHERE tx_signature = ?
	                    UNION ALL SELECT 1 AS n FROM subscriptions WHERE payment_tx_signature = ?`,
		[]interface{}{sig, sig}, &used) {
		oh.AckError("STORAGE_ERROR", "could not read whether the signature was used", true)
		return
	}
	if len(used) > 0 {
		oh.AckError("SIGNATURE_USED", "this transaction has been used already", false)
		return
	}
	want, wantOK := oh.CryptoWantOf(q.PayerAddress, q.Recipient, q.Mint, q.AmountBaseUnits, q.CreatedAt, q.ValidUntil)
	days, knownPeriod := oh.SubscriptionPeriodDays[q.Period]
	if !wantOK || !knownPeriod {
		oh.LogError("subscription-crypto-confirm: quote " + oh.RedactID(req.QuoteID) + " holds what no quote writes")
		oh.AckError("SERVER_ERROR", "the quote could not be read", false)
		return
	}

	rpcURL, missing := oh.SolanaRPCURL()
	if missing != "" {
		oh.AckMisconfigured(missing)
		return
	}
	tx, code := oh.FetchSolanaTx(rpcURL, sig)
	if code == "" {
		code = oh.JudgeCryptoPayment(tx, want)
	}
	if code != "" {
		refuse(code, req.QuoteID, caller, sig, now)
		return
	}

	// Paid. What the account holds decides whether the line can stack (the
	// quote refused this already; a store line or a gift may have landed since).
	active, readOK := oh.ReadActiveSubscription(caller)
	if !readOK {
		oh.AckError("STORAGE_ERROR", "could not read the account's subscription", true)
		return
	}
	switch oh.StackConflict(active, q.Tier) {
	case oh.StackLifetime:
		refuse("STACK_LIFETIME", req.QuoteID, caller, sig, now)
		return
	case oh.StackDowngrade:
		refuse("STACK_WOULD_DOWNGRADE", req.QuoteID, caller, sig, now)
		return
	}

	subID := "sub_crypto_" + req.QuoteID
	nowIso := oh.NowIso()
	home := "user/" + caller + "/account"
	applied := w.Applied()
	expired := q.CreatedAt + oh.CryptoQuoteConfirmableMs
	if !w.Commit(oh.Write{
		Home: home,
		// Read once as the commit starts: a quote credited, refused or expired
		// since the reads above, or a signature used since, is refused here.
		Guard: oh.Cond{
			SQL: `EXISTS (SELECT 1 FROM crypto_quotes WHERE quote_id = ? AND user_id = ? AND status = 'OPEN' AND ? <= ?)
			      AND NOT EXISTS (SELECT 1 FROM crypto_quotes WHERE tx_signature = ?)
			      AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE payment_tx_signature = ?)`,
			Args: []interface{}{req.QuoteID, caller, now, expired, sig, sig},
		},
		Change: []oh.DBOp{
			// First: its UNIQUE signature is the first constraint the commit can
			// break (Taken).
			oh.Exec(`UPDATE crypto_quotes SET status = 'PAID', tx_signature = ?, settled_at = ?
			          WHERE quote_id = ? AND status = 'OPEN' AND `+applied.SQL,
				append([]interface{}{sig, now, req.QuoteID}, applied.Args...)...),
			// The expiry is computed where the row is written, so a gift or a
			// store line landing at once stacks and does not overlap. A crypto
			// line keeps 7 days' grace past its expiry.
			oh.Exec(`INSERT INTO subscriptions
			    (subscription_id, user_id, tier, source, starts_at, expires_at, access_until,
			     payment_tx_signature, payment_reference, payment_token, payment_amount, payment_period,
			     created_at, updated_at)
			 SELECT ?, ?, ?, 'CRYPTO', ?, e.at, datetime(e.at, '`+oh.CryptoGraceModifier+`'), ?, ?, ?, ?, ?, ?, ?
			 FROM (SELECT `+oh.ExtendedExpirySQL+` AS at) e
			 WHERE `+applied.SQL,
				append([]interface{}{subID, caller, q.Tier, nowIso, sig, req.QuoteID, q.Currency,
					q.AmountBaseUnits, periodCanon[q.Period], nowIso, nowIso, caller, q.Tier, days},
					applied.Args...)...),
		},
		// The signature or the quote was taken between the reads and the commit
		// (another device of the account confirming the same payment): nothing
		// of the write landed.
		Taken: func(change int) bool {
			oh.AckError("SIGNATURE_USED", "this transaction has been used already", false)
			return true
		},
		Event: w.EventFrom(home, "subscription.created", oh.SubscriptionEventJSON,
			`FROM subscriptions s WHERE s.subscription_id = ?`, []interface{}{subID},
			map[string]string{"subscription_id": subID, "user_id": caller, "tier": q.Tier, "source": "CRYPTO"},
			oh.StampServerSeq),
		Owe: w.OweTierChanged(home, caller),
	}, oh.Done(map[string]interface{}{
		"subscription_id": subID, "tier": q.Tier, "period": q.Period, "days": days,
		"currency": q.Currency, "source": "CRYPTO",
	}), oh.RefusedFrom(`CASE
	    WHEN NOT EXISTS (SELECT 1 FROM crypto_quotes WHERE quote_id = ? AND user_id = ?)
	      THEN `+oh.RefusalSQL("QUOTE_NOT_FOUND", "not_found")+`
	    WHEN EXISTS (SELECT 1 FROM crypto_quotes WHERE quote_id = ? AND status = 'PAID')
	      THEN `+oh.RefusalSQL("QUOTE_SETTLED", "settled")+`
	    WHEN EXISTS (SELECT 1 FROM crypto_quotes WHERE quote_id = ? AND status = 'REFUSED')
	      THEN `+oh.RefusalSQL("QUOTE_REFUSED", "refused")+`
	    WHEN EXISTS (SELECT 1 FROM crypto_quotes WHERE quote_id = ? AND ? > ?)
	      THEN `+oh.RefusalSQL("QUOTE_EXPIRED", "expired")+`
	    ELSE `+oh.RefusalSQL("SIGNATURE_USED", "used")+` END`,
		req.QuoteID, caller, req.QuoteID, req.QuoteID, req.QuoteID, now, expired)) {
		return
	}
	notify(caller, q.Tier, subID, active != nil)
}

// refuse answers a payment that does not pay the quote. A refusal that may
// change (the node, a transaction not landed yet) is retryable and recorded
// nowhere; so is a transaction another wallet signed. Any other refusal of the
// account's own transaction is final: the quote is marked REFUSED with its
// reason and the signature, which is then used.
func refuse(code, quoteID, caller, sig string, now int64) {
	if oh.CryptoRetryable(code) {
		oh.AckError(code, "the payment cannot be read on Solana yet", true)
		return
	}
	// A failed transaction moved nothing, and another wallet's is not the
	// account's to spend: neither is recorded.
	if code != oh.CryptoWrongPayer && code != oh.CryptoTxFailed {
		if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(
			`UPDATE crypto_quotes SET status = 'REFUSED', refusal = ?, tx_signature = ?, settled_at = ?
			  WHERE quote_id = ? AND user_id = ? AND status = 'OPEN'`,
			code, sig, now, quoteID, caller,
		)}); err != nil {
			if oh.ConstraintFailedAt(err, 0) {
				oh.AckError("SIGNATURE_USED", "this transaction has been used already", false)
				return
			}
			oh.AckDBError("subscription-crypto-confirm: the refusal could not be recorded", err)
			return
		}
		oh.LogInfo("subscription-crypto-confirm: quote " + oh.RedactID(quoteID) + " refused: " + code)
	}
	oh.AckErrorWithDetails(code, "the transaction does not pay this quote", false,
		map[string]interface{}{"reason": code})
}

// notify wakes the account's devices once, at the credit: a renewal when it
// held a line, else an activation or a return. Best effort: a failure is
// logged; the line is recorded and synced either way. Only after THIS run's
// commit: a resend is answered from its record before it gets here.
func notify(userID, tier, subID string, held bool) {
	event := oh.SubscriptionRenewed
	if !held {
		var prior []struct {
			C int `json:"c"`
		}
		if err := oh.DBQueryV2(`SELECT COUNT(*) AS c FROM subscriptions
		     WHERE user_id = ? AND subscription_id != ? AND source IN ('CRYPTO', 'APPLE', 'GOOGLE')`,
			[]interface{}{userID, subID}, &prior); err != nil {
			oh.LogError("subscription-crypto-confirm: no wake, the prior lines could not be read: " + err.Error())
			return
		}
		event = oh.SubscriptionActivated
		if len(prior) == 1 && prior[0].C > 0 {
			event = oh.SubscriptionReactivated
		}
	}
	if _, err := oh.SendAccountWake("subscription-crypto-confirm", userID, "",
		oh.Wake{Type: oh.WakeSubscription, SubscriptionEvent: event, Tier: tier}, oh.WakeOpts{}); err != nil {
		oh.LogError("subscription-crypto-confirm: wake not sent: " + err.Error())
	}
}
