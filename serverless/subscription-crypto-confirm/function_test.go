//go:build !wasip1

// subscription-crypto-confirm credits the APK's crypto payment:
// only the account's own wallet's transaction of exactly the quoted amount, in
// the quote's window, once. The judgement itself is oramahost/cryptopay_test.go;
// this file holds the order of the refusals, what is recorded and what is not,
// and the credit's one commit. The commit's statements are EXECUTED against a
// real SQLite by tests/specs/crypto-confirm-sql.test.ts (vectors_test.go).
//
// RULE FOR THIS FILE: every assertion traces to the rules.
package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	finished = `[{"user_id":"carol","is_active":1}]`
	quoteID  = "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b"
	// base58(sha512("payment-a")), a 64-byte signature in its one spelling.
	sig      = "2JszaUG7fiqamEVcbBuPUik6mzQpfVgLsa99iC816L5HQeXuLyhn6M8XzLP3BoW1ng28CyppSPHst4Qq24JuNL46"
	payer    = "CaRoL1111111111111111111111111111111111111"
	stranger = "MaLLoRy11111111111111111111111111111111111"
	carolAta = "CaRoLUsdcAta111111111111111111111111111111"
	// A fixture receiving address (base58(sha256("ref-s"))), never the real one:
	// that is the owner's secret, and the confirm reads it from the quote.
	treasury = "3G38uZC9fZPjtdaQRxrURwne1qDHZaqLi7uPcxWR6oTL"
	// Another one (base58(sha256("treasury-b"))): the address a later quote names.
	newTreasury = "HF3c6fQwmS19P2e1eZtmVbGraiJF46586HNuoCUecZZc"
	quotedMs    = int64(1800000000000)
	clockMs     = quotedMs + 120_000 // confirmed two minutes after the quote
)

// receiving is the fixture receiving address's account for `mint` (derived).
func receiving(mint string) string {
	a, ok := oh.CryptoReceivingAccount(treasury, mint)
	if !ok {
		panic(mint)
	}
	return a
}

var usdcAta = receiving(oh.USDCMint)

const body = `{"quote_id":"` + quoteID + `","signature":"` + sig + `"}`

// quote is carol's open USDC quote for VIP 1 month, made at `createdMs`.
func quote(createdMs int64) string {
	return `[{"user_id":"carol","payer_address":"` + payer + `","recipient":"` + treasury + `","tier":"VIP","period":"1mo","currency":"USDC",
	  "mint":"` + oh.USDCMint + `","amount_base_units":"20000000","created_at":` + strconv.FormatInt(createdMs, 10) + `,
	  "valid_until":` + strconv.FormatInt(createdMs+oh.CryptoQuoteValidMs, 10) + `,"status":"OPEN","tx_signature":null,"refusal":null}]`
}

// usdcTx: `from` moves `sent` USDC from its token account to `toAta` (owned by
// the receiving address), one minute after the quote.
func usdcTx(from string, sent uint64, mint, toAta string) string {
	return tokenTx(from, sent, mint, toAta, treasury)
}

// tokenTx is usdcTx to the token account `toAta` of `owner`.
func tokenTx(from string, sent uint64, mint, toAta, owner string) string {
	b := func(idx int, owner string, amount uint64) string {
		return `{"accountIndex":` + strconv.Itoa(idx) + `,"mint":"` + mint + `","owner":"` + owner +
			`","uiTokenAmount":{"amount":"` + strconv.FormatUint(amount, 10) + `"}}`
	}
	tx := `{"jsonrpc":"2.0","id":"tx","result":{"blockTime":` + strconv.FormatInt(quotedMs/1000+60, 10) + `,
	  "meta":{"err":null,"fee":5000,"preBalances":[1000000000,2039280,2039280],"postBalances":[999995000,2039280,2039280],
	    "preTokenBalances":[` + b(1, from, 500_000_000) + `,` + b(2, owner, 7_000_000) + `],
	    "postTokenBalances":[` + b(1, from, 500_000_000-sent) + `,` + b(2, owner, 7_000_000+sent) + `]},
	  "transaction":{"message":{"accountKeys":["` + from + `","` + carolAta + `","` + toAta + `"]}}}}`
	out, _ := json.Marshal(oh.HTTPResponse{Status: 200, Body: tx})
	return string(out)
}

var notConfirmed = func() string {
	out, _ := json.Marshal(oh.HTTPResponse{Status: 200, Body: `{"jsonrpc":"2.0","id":"tx","result":null}`})
	return string(out)
}()

const (
	unused   = `[]`
	noActive = `[]`
)

// confirming is carol's confirm: the reads in order (the account, the record,
// the quote, whether the signature was used, then the active line), the node's
// answer, and the transactions.
func confirming(node string, queries ...string) {
	oh.ResetHost()
	oh.Host.ClockMs = clockMs
	oh.Host.CallerJWT = payer
	oh.Host.Secrets["HELIUS_API_KEY"] = "k"
	oh.Host.QueryResults = append([]string{finished, oh.NoRecord}, queries...)
	if node != "" {
		oh.Host.HTTPResults = []string{node}
	}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.TxAutoWhenEmpty = true
}

func code(out string) string {
	var ack struct {
		Error struct {
			Code      string `json:"code"`
			Retryable bool   `json:"retryable"`
		} `json:"error"`
	}
	_ = json.Unmarshal([]byte(out), &ack)
	return ack.Error.Code
}

func TestConfirm_theExactPaymentFromTheAccountsWalletIsCredited_inOneWrite(t *testing.T) {
	confirming(usdcTx(payer, 20_000_000, oh.USDCMint, usdcAta), quote(quotedMs), unused, noActive)
	out := oh.RunMain(t, main, body)
	for _, want := range []string{`"ok":true`, `"tier":"VIP"`, `"period":"1mo"`, `"source":"CRYPTO"`,
		`"subscription_id":"sub_crypto_` + quoteID + `"`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	// MUTATION: the quote, the line, the event or the record outside one commit.
	ops := oh.CommitWith(t, "UPDATE crypto_quotes SET status = 'PAID'", "INSERT INTO subscriptions",
		"INSERT INTO events", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("subscription.crypto-confirm", "carol", "crypto_"+quoteID)) {
		t.Fatalf("one record per quote: %s", got)
	}
	// MUTATION: the guard dropped — a signature used since the reads credits twice.
	rec := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	for _, want := range []string{"status = 'OPEN'", "NOT EXISTS (SELECT 1 FROM crypto_quotes WHERE tx_signature = ?)",
		"NOT EXISTS (SELECT 1 FROM subscriptions WHERE payment_tx_signature = ?)"} {
		if !strings.Contains(rec, want) {
			t.Fatalf("the guard holds %q: %s", want, rec)
		}
	}
	for _, frag := range []string{"UPDATE crypto_quotes", "INSERT INTO subscriptions"} {
		if !strings.Contains(oh.SQLOf(ops, frag), "applied = 1") {
			t.Fatalf("%s waits on the guard", frag)
		}
	}
	// The line: CRYPTO, stacked by the shared expression on the quote's tier,
	// bound to the signature and the quote.
	line := oh.SQLOf(ops, "INSERT INTO subscriptions")
	if !strings.Contains(line, oh.ExtendedExpirySQL) || !strings.Contains(line, "'CRYPTO'") ||
		!strings.Contains(line, oh.CryptoGraceModifier) {
		t.Fatalf("the line: %s", line)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO subscriptions"); !strings.Contains(got, sig+" "+quoteID+" USDC 20000000 MONTH") ||
		!strings.Contains(got, "carol VIP 30") {
		t.Fatalf("the signature, the quote, the asset, the amount; stacked on carol's VIP by 30 days: %s", got)
	}
	if !oh.TierChangedOwed(ops, "carol") {
		t.Fatalf("the accounts related to carol are owed user.tier_changed")
	}
	// The node was asked for this signature, in its one spelling.
	if len(oh.Host.HTTPCalls) != 1 || !strings.Contains(oh.Host.HTTPCalls[0].Body, `"`+sig+`"`) {
		t.Fatalf("the node is asked once for the signature: %v", oh.Host.HTTPCalls)
	}
}

func TestConfirm_anotherWalletsTransactionIsRefused_andRecordedNowhere(t *testing.T) {
	confirming(usdcTx(stranger, 20_000_000, oh.USDCMint, usdcAta), quote(quotedMs), unused)
	out := oh.RunMain(t, main, body)
	if code(out) != oh.CryptoWrongPayer {
		t.Fatalf("want WRONG_PAYER: %s", out)
	}
	// MUTATION: the stranger's signature recorded on carol's quote — its real
	// owner could never use it again.
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing is written: %v", oh.Host.TxOps)
	}
}

func TestConfirm_oneUnitMoreOrLess_isRefusedForGood_andRecorded(t *testing.T) {
	for _, paid := range []uint64{19_999_999, 20_000_001} {
		confirming(usdcTx(payer, paid, oh.USDCMint, usdcAta), quote(quotedMs), unused)
		out := oh.RunMain(t, main, body)
		if code(out) != oh.CryptoAmountMismatch || strings.Contains(out, `"retryable":true`) {
			t.Fatalf("%d: want AMOUNT_MISMATCH, final: %s", paid, out)
		}
		ops := oh.CommitWith(t, "UPDATE crypto_quotes SET status = 'REFUSED'")
		if got := oh.ArgsOf(ops, "UPDATE crypto_quotes"); !strings.Contains(got, "AMOUNT_MISMATCH "+sig) ||
			!strings.Contains(got, quoteID+" carol") {
			t.Fatalf("the quote is refused with its reason and the signature: %s", got)
		}
		if strings.Contains(strings.Join(oh.Host.TxOps, " "), "INSERT INTO subscriptions") {
			t.Fatal("no line")
		}
	}
}

func TestConfirm_anotherAssetIsWrongMint(t *testing.T) {
	confirming(usdcTx(payer, 20_000_000, oh.AnchatMint, receiving(oh.AnchatMint)), quote(quotedMs), unused)
	if out := oh.RunMain(t, main, body); code(out) != oh.CryptoWrongMint {
		t.Fatalf("want WRONG_MINT: %s", out)
	}
}

func TestConfirm_aUsedSignatureIsRefused_beforeTheChainIsAsked(t *testing.T) {
	confirming(usdcTx(payer, 20_000_000, oh.USDCMint, usdcAta), quote(quotedMs), `[{"n":1}]`)
	out := oh.RunMain(t, main, body)
	// MUTATION: the check dropped — one payment credits a second quote.
	if code(out) != "SIGNATURE_USED" || len(oh.Host.HTTPCalls) != 0 || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want SIGNATURE_USED, nothing asked or written: %s %v %v", out, oh.Host.HTTPCalls, oh.Host.TxOps)
	}
	if q := oh.Host.Queries[3]; !strings.Contains(q.Query, "FROM crypto_quotes WHERE tx_signature = ?") ||
		!strings.Contains(q.Query, "FROM subscriptions WHERE payment_tx_signature = ?") || q.Args != `["`+sig+`","`+sig+`"]` {
		t.Fatalf("both tables, the one spelling: %+v", q)
	}
}

func TestConfirm_anExpiredQuoteIsRefused(t *testing.T) {
	// Created 90 minutes and a millisecond before the confirm.
	confirming("", quote(clockMs-oh.CryptoQuoteConfirmableMs-1), unused)
	out := oh.RunMain(t, main, body)
	// MUTATION: no expiry — a quote confirmable for ever.
	if code(out) != "QUOTE_EXPIRED" || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want QUOTE_EXPIRED: %s", out)
	}
}

func TestConfirm_aPaymentAfterTheQuotesTenMinutesIsRefused(t *testing.T) {
	// The quote was made 11 minutes before the payment's block.
	confirming(usdcTx(payer, 20_000_000, oh.USDCMint, usdcAta), quote(quotedMs-11*60_000), unused)
	if out := oh.RunMain(t, main, body); code(out) != oh.CryptoPaidOutsideQuote {
		t.Fatalf("want PAID_OUTSIDE_QUOTE: %s", out)
	}
}

func TestConfirm_anotherAccountsQuoteIsNotFound(t *testing.T) {
	confirming("", `[]`)
	out := oh.RunMain(t, main, body)
	if code(out) != "QUOTE_NOT_FOUND" {
		t.Fatalf("want QUOTE_NOT_FOUND: %s", out)
	}
	// MUTATION: the quote read by id alone — carol confirms dave's quote.
	if q := oh.Host.Queries[2]; !strings.Contains(q.Query, "quote_id = ? AND user_id = ?") || q.Args != `["`+quoteID+`","carol"]` {
		t.Fatalf("read as carol's: %+v", q)
	}
}

func TestConfirm_aTransactionNotOnTheChainYetIsRetryable_andRecordedNowhere(t *testing.T) {
	confirming(notConfirmed, quote(quotedMs), unused)
	out := oh.RunMain(t, main, body)
	if code(out) != oh.CryptoTxNotConfirmed || !strings.Contains(out, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want TX_NOT_CONFIRMED, retryable, nothing written: %s %v", out, oh.Host.TxOps)
	}
}

func TestConfirm_aMalformedSignatureIsRefused_beforeAnyRead(t *testing.T) {
	confirming("")
	out := oh.RunMain(t, main, `{"quote_id":"`+quoteID+`","signature":"2`+sig[1:]+`x"}`)
	if !strings.Contains(out, "signature_malformed") || len(oh.Host.Queries) != 1 {
		t.Fatalf("refused after the caller check alone: %s %v", out, oh.Host.Queries)
	}
}

func TestConfirm_aPaymentIsJudgedAgainstTheAddressItsQuoteNamed(t *testing.T) {
	// The owner moved the receiving address after this quote was made; the
	// payment went to the NEW one. The quote named the old one: not credited.
	// MUTATION: the confirm reading the secret instead of the quote's record.
	newAta, _ := oh.CryptoReceivingAccount(newTreasury, oh.USDCMint)
	confirming(tokenTx(payer, 20_000_000, oh.USDCMint, newAta, newTreasury), quote(quotedMs), unused)
	oh.Host.Secrets[oh.CryptoTreasurySecret] = newTreasury
	if out := oh.RunMain(t, main, body); code(out) != oh.CryptoWrongRecipient {
		t.Fatalf("want WRONG_RECIPIENT: %s", out)
	}
}
