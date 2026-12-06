//go:build !wasip1

// subscription-crypto-quote fixes what one APK crypto payment must be: the exact amount of USDC (the list price), SOL or ANCHAT (the
// live price, ANCHAT 20 % off), from the account's own wallet, for 10 minutes.
//
// RULE FOR THIS FILE: every assertion traces to the rules.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	finished = `[{"user_id":"carol","is_active":1}]`
	payer    = "FU2EyjtT3vbazk95XBr54ijbppMZmKGZew6UqhDVD3x" // base58(sha256("ref-r")): a Solana key
	clockMs  = int64(1800000000000)
	// Fixture receiving addresses (base58 of sha256("ref-s") and of
	// sha256("treasury-b")), never the real one: that is the owner's secret.
	treasury    = "3G38uZC9fZPjtdaQRxrURwne1qDHZaqLi7uPcxWR6oTL"
	newTreasury = "HF3c6fQwmS19P2e1eZtmVbGraiJF46586HNuoCUecZZc"
)

func quoting(queries ...string) {
	oh.ResetHost()
	oh.Host.ClockMs = clockMs
	oh.Host.CallerJWT = payer
	oh.Host.Secrets[oh.CryptoTreasurySecret] = treasury
	oh.Host.Secrets["HELIUS_API_KEY"] = "k"
	oh.Host.QueryResults = append([]string{finished}, queries...)
	oh.Host.TxResults = []string{oh.TxAuto}
}

func price(mint string, usd string) string {
	out, _ := json.Marshal(oh.HTTPResponse{Status: 200, Body: `{"` + mint + `":{"usdPrice":` + usd + `}}`})
	return string(out)
}

type answer struct {
	OK     bool `json:"ok"`
	Result struct {
		QuoteID         string `json:"quote_id"`
		Amount          string `json:"amount_base_units"`
		Mint            string `json:"mint"`
		Decimals        int    `json:"decimals"`
		Recipient       string `json:"recipient"`
		Payer           string `json:"payer"`
		ValidUntil      int64  `json:"valid_until"`
		ConfirmableTill int64  `json:"confirmable_until"`
	} `json:"result"`
	Error struct {
		Code      string `json:"code"`
		Retryable bool   `json:"retryable"`
	} `json:"error"`
}

func run(t *testing.T, body string) answer {
	t.Helper()
	out := oh.RunMain(t, main, body)
	var a answer
	if err := json.Unmarshal([]byte(out), &a); err != nil {
		t.Fatalf("%s", out)
	}
	return a
}

func TestQuote_USDCIsTheListPrice_fromTheAccountsIdentity_forTenMinutes(t *testing.T) {
	quoting(`[]`, `[]`, `[{"n":0}]`)
	a := run(t, `{"tier":"VIP","period":"6mo","currency":"USDC"}`)
	if !a.OK || a.Result.Amount != "100000000" || a.Result.Mint != oh.USDCMint || a.Result.Decimals != 6 {
		t.Fatalf("VIP 6 months is 100 USDC: %+v", a)
	}
	// MUTATION: another address paid to, or the payer taken from the request.
	if a.Result.Recipient != treasury || a.Result.Payer != payer {
		t.Fatalf("the receiving address, the account's identity: %+v", a.Result)
	}
	if a.Result.ValidUntil != clockMs+10*60_000 || a.Result.ConfirmableTill != clockMs+90*60_000 {
		t.Fatalf("10 minutes to pay, 90 to confirm: %+v", a.Result)
	}
	if len(oh.Host.HTTPCalls) != 0 {
		t.Fatal("USDC asks no price feed")
	}
	ops := oh.CommitWith(t, "INSERT INTO crypto_quotes")
	if got := oh.ArgsOf(ops, "INSERT INTO crypto_quotes"); !strings.Contains(got,
		a.Result.QuoteID+" carol "+payer+" "+treasury+" VIP 6mo USDC "+oh.USDCMint+" 100000000 100 <nil>") {
		t.Fatalf("the row holds what the answer says: %s", got)
	}
}

func TestQuote_SOLAndANCHATArePricedLive_ANCHATTwentyPercentOff(t *testing.T) {
	quoting(`[]`, `[]`, `[{"n":0}]`)
	oh.Host.HTTPResults = []string{price("So11111111111111111111111111111111111111112", "160")}
	a := run(t, `{"tier":"PREMIUM","period":"1mo","currency":"SOL"}`)
	if !a.OK || a.Result.Amount != "31250000" || a.Result.Mint != oh.CryptoSolMint || a.Result.Decimals != 9 {
		t.Fatalf("$5 at $160 is 0.03125 SOL: %+v", a)
	}
	quoting(`[]`, `[]`, `[{"n":0}]`)
	oh.Host.HTTPResults = []string{price(oh.AnchatMint, "0.002")}
	a = run(t, `{"tier":"PREMIUM","period":"1yr","currency":"ANCHAT"}`)
	if !a.OK || a.Result.Amount != "18000000000" {
		t.Fatalf("$45 less 20 %% at $0.002 is 18000 ANCHAT: %+v", a)
	}
}

func TestQuote_noPriceIsNoQuote(t *testing.T) {
	quoting(`[]`, `[]`, `[{"n":0}]`)
	out, _ := json.Marshal(oh.HTTPResponse{Status: 503})
	oh.Host.HTTPResults = []string{string(out)}
	a := run(t, `{"tier":"VIP","period":"1mo","currency":"ANCHAT"}`)
	// MUTATION: a quote priced without a price.
	if a.OK || a.Error.Code != "PRICE_UNAVAILABLE" || !a.Error.Retryable || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want PRICE_UNAVAILABLE, retryable, nothing written: %+v", a)
	}
}

func TestQuote_whatCannotStackIsRefused(t *testing.T) {
	quoting(`[{"tier":"VIP","expires_at":"2030-01-01 00:00:00"}]`)
	if a := run(t, `{"tier":"PREMIUM","period":"1mo","currency":"USDC"}`); a.OK || a.Error.Code != "CONFLICT" {
		t.Fatalf("Premium on VIP time: %+v", a)
	}
	quoting(`[{"tier":"PREMIUM","expires_at":null}]`)
	if a := run(t, `{"tier":"VIP","period":"1mo","currency":"USDC"}`); a.OK || a.Error.Code != "CONFLICT" {
		t.Fatalf("a lifetime tier: %+v", a)
	}
}

func TestQuote_aRenewingStoreLineCoveringThePlanIsRefused(t *testing.T) {
	quoting(`[]`, `[{"tier":"VIP","source":"GOOGLE"}]`)
	if a := run(t, `{"tier":"PREMIUM","period":"1mo","currency":"USDC"}`); a.OK || a.Error.Code != "ALREADY_ENTITLED" {
		t.Fatalf("paying twice: %+v", a)
	}
}

func TestQuote_fiveOpenQuotesAreTheLimit(t *testing.T) {
	quoting(`[]`, `[]`, `[{"n":5}]`)
	if a := run(t, `{"tier":"VIP","period":"1mo","currency":"USDC"}`); a.OK || a.Error.Code != "RATE_LIMITED" {
		t.Fatalf("%+v", a)
	}
}

func TestQuote_anUnknownPlanOrCurrencyIsRefused(t *testing.T) {
	for _, body := range []string{
		`{"tier":"VIP","period":"1mo","currency":"BTC"}`,
		`{"tier":"VIP","period":"2mo","currency":"USDC"}`,
		`{"tier":"FREE","period":"1mo","currency":"USDC"}`,
	} {
		quoting()
		if a := run(t, body); a.OK || a.Error.Code != "VALIDATION_FAILED" {
			t.Fatalf("%s: %+v", body, a)
		}
	}
}

func TestQuote_noReceivingAddressIsNoQuote(t *testing.T) {
	for _, value := range []string{"", "0x1234", treasury + "x"} {
		quoting()
		oh.Host.Secrets[oh.CryptoTreasurySecret] = value
		a := run(t, `{"tier":"VIP","period":"1mo","currency":"USDC"}`)
		// MUTATION: a default address, or a value taken as one unread.
		if a.OK || a.Error.Code != "NAMESPACE_MISCONFIGURED" || !a.Error.Retryable || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%q: want NAMESPACE_MISCONFIGURED, retryable, nothing written: %+v", value, a)
		}
	}
}

// The confirm reads the chain through Helius: without the key no quote is made,
// so nobody pays what could not be confirmed.
func TestQuote_noHeliusKeyIsNoQuote(t *testing.T) {
	quoting()
	delete(oh.Host.Secrets, "HELIUS_API_KEY")
	out := oh.RunMain(t, main, `{"tier":"VIP","period":"1mo","currency":"USDC"}`)
	// MUTATION: the treasury alone checked — a payment lands that no confirm can read.
	if !strings.Contains(out, `"NAMESPACE_MISCONFIGURED"`) || !strings.Contains(out, `"helius_api_key_missing"`) ||
		!strings.Contains(out, `"retryable":true`) || len(oh.Host.TxOps) != 0 || len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("want helius_api_key_missing, nothing written or fetched: %s", out)
	}
}

func TestQuote_aChangedAddressIsTheNextQuotesRecipient(t *testing.T) {
	quoting(`[]`, `[]`, `[{"n":0}]`)
	if a := run(t, `{"tier":"VIP","period":"1mo","currency":"USDC"}`); a.Result.Recipient != treasury {
		t.Fatalf("%+v", a)
	}
	// The owner changes the secret: the next quote names the new address, and
	// records it (its confirm judges against it).
	quoting(`[]`, `[]`, `[{"n":0}]`)
	oh.Host.Secrets[oh.CryptoTreasurySecret] = newTreasury
	a := run(t, `{"tier":"VIP","period":"1mo","currency":"USDC"}`)
	if a.Result.Recipient != newTreasury {
		t.Fatalf("the new address: %+v", a)
	}
	ops := oh.CommitWith(t, "INSERT INTO crypto_quotes")
	if got := oh.ArgsOf(ops, "INSERT INTO crypto_quotes"); !strings.Contains(got, payer+" "+newTreasury+" VIP") {
		t.Fatalf("recorded on the quote: %s", got)
	}
}
