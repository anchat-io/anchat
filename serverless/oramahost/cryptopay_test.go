//go:build !wasip1

// The APK's crypto payment, judged: a transaction pays a
// quote only when the account's own wallet signed and paid it, the receiving
// address got exactly the quoted amount of the quoted asset, and its block time
// is in the quote's window. Each case below is one way a payment is NOT the
// quote's, next to the one that is.
//
// RULE FOR THIS FILE: every assertion traces to the rules
// (exact amount only, the payer bound to the account, the quote's 10 minutes).
package oramahost

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"
)

const (
	payerAddr    = "CaRoL1111111111111111111111111111111111111"
	strangerAddr = "MaLLoRy11111111111111111111111111111111111"
	payerUSDC    = "CaRoLUsdcAta111111111111111111111111111111"
	payerAnchat  = "CaRoLAnchatAta1111111111111111111111111111"
	tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
	quotedAtSec  = int64(1800000000)
	// A fixture receiving address (base58(sha256("ref-s"))), never the real one:
	// the real one is the owner's secret.
	treasury = "3G38uZC9fZPjtdaQRxrURwne1qDHZaqLi7uPcxWR6oTL"
)

func want(mint string, amount uint64) CryptoPaymentWant {
	w, ok := CryptoWantOf(payerAddr, treasury, mint, strconv.FormatUint(amount, 10),
		quotedAtSec*1000, quotedAtSec*1000+CryptoQuoteValidMs)
	if !ok {
		panic("want")
	}
	return w
}

type bal struct {
	idx         int
	mint, owner string
	amount      uint64
}

func tb(b bal) SolanaTokenBalance {
	var s SolanaTokenBalance
	s.AccountIndex, s.Mint, s.Owner = b.idx, b.mint, b.owner
	s.UiTokenAmount.Amount = strconv.FormatUint(b.amount, 10)
	return s
}

// tokenTx: `from` moves `sent` of `mint` from its token account to `toATA`
// (owned by `toOwner`), at `blockTime`.
func tokenTx(from, fromATA, mint, toATA, toOwner string, sent uint64, blockTime int64) *SolanaTx {
	raw := `{"blockTime":` + strconv.FormatInt(blockTime, 10) + `,"meta":{"err":null,"fee":5000,
	  "preBalances":[1000000000,2039280,2039280,1],"postBalances":[999995000,2039280,2039280,1]},
	  "transaction":{"message":{"accountKeys":["` + from + `","` + fromATA + `","` + toATA + `","` + tokenProgram + `"]}}}`
	var tx SolanaTx
	if err := json.Unmarshal([]byte(raw), &tx); err != nil {
		panic(err)
	}
	tx.Meta.PreTokenBalances = []SolanaTokenBalance{
		tb(bal{1, mint, from, 500_000_000}), tb(bal{2, mint, toOwner, 7_000_000}),
	}
	tx.Meta.PostTokenBalances = []SolanaTokenBalance{
		tb(bal{1, mint, from, 500_000_000 - sent}), tb(bal{2, mint, toOwner, 7_000_000 + sent}),
	}
	return &tx
}

// solTx: `from` sends `sent` lamports to `to`, paying 5000 in fees.
func solTx(from, to string, sent uint64, blockTime int64) *SolanaTx {
	raw := `{"blockTime":` + strconv.FormatInt(blockTime, 10) + `,"meta":{"err":null,"fee":5000,
	  "preBalances":[5000000000,100,1],
	  "postBalances":[` + strconv.FormatUint(5000000000-sent-5000, 10) + `,` + strconv.FormatUint(100+sent, 10) + `,1],
	  "preTokenBalances":[],"postTokenBalances":[]},
	  "transaction":{"message":{"accountKeys":["` + from + `","` + to + `","11111111111111111111111111111111"]}}}`
	var tx SolanaTx
	if err := json.Unmarshal([]byte(raw), &tx); err != nil {
		panic(err)
	}
	return &tx
}

func ata(mint string) string {
	a, ok := CryptoReceivingAccount(treasury, mint)
	if !ok {
		panic("ata")
	}
	return a
}

var usdcATA = ata(USDCMint)
var anchatATA = ata(AnchatMint)

func usdcPaid(amount uint64) *SolanaTx {
	return tokenTx(payerAddr, payerUSDC, USDCMint, usdcATA, treasury, amount, quotedAtSec+30)
}

func TestJudge_theExactPaymentFromTheAccountsWalletPays(t *testing.T) {
	cases := map[string]struct {
		tx *SolanaTx
		w  CryptoPaymentWant
	}{
		"USDC":   {usdcPaid(20_000_000), want(USDCMint, 20_000_000)},
		"ANCHAT": {tokenTx(payerAddr, payerAnchat, AnchatMint, anchatATA, treasury, 123_456_789, quotedAtSec+599), want(AnchatMint, 123_456_789)},
		"SOL":    {solTx(payerAddr, treasury, 31_250_001, quotedAtSec+1), want(CryptoSolMint, 31_250_001)},
	}
	for name, c := range cases {
		if got := JudgeCryptoPayment(c.tx, c.w); got != "" {
			t.Fatalf("%s: a payment of exactly the quote pays it, got %s", name, got)
		}
	}
}

func TestJudge_oneUnitMoreOrLessIsNoPayment(t *testing.T) {
	// MUTATION: `>=` (the old settlement's rule) or a tolerance — an overpaid
	// or underpaid quote credited.
	for _, paid := range []uint64{19_999_999, 20_000_001} {
		if got := JudgeCryptoPayment(usdcPaid(paid), want(USDCMint, 20_000_000)); got != CryptoAmountMismatch {
			t.Fatalf("USDC %d for 20000000: want AMOUNT_MISMATCH, got %q", paid, got)
		}
	}
	for _, paid := range []uint64{31_250_000, 31_250_002} {
		tx := solTx(payerAddr, treasury, paid, quotedAtSec+1)
		if got := JudgeCryptoPayment(tx, want(CryptoSolMint, 31_250_001)); got != CryptoAmountMismatch {
			t.Fatalf("SOL %d for 31250001: want AMOUNT_MISMATCH, got %q", paid, got)
		}
	}
}

func TestJudge_anotherWalletsPaymentIsNotTheAccounts(t *testing.T) {
	// MUTATION: the payer not compared — a stranger's payment of the same
	// amount (public on the chain) credits whoever names its signature first.
	tx := tokenTx(strangerAddr, payerUSDC, USDCMint, usdcATA, treasury, 20_000_000, quotedAtSec+30)
	if got := JudgeCryptoPayment(tx, want(USDCMint, 20_000_000)); got != CryptoWrongPayer {
		t.Fatalf("want WRONG_PAYER, got %q", got)
	}
	sol := solTx(strangerAddr, treasury, 5, quotedAtSec+1)
	if got := JudgeCryptoPayment(sol, want(CryptoSolMint, 5)); got != CryptoWrongPayer {
		t.Fatalf("SOL: want WRONG_PAYER, got %q", got)
	}
}

func TestJudge_theAccountPayingFeesForAStrangersTokensIsNotItsPayment(t *testing.T) {
	// The account signs as fee payer, but the tokens leave another wallet.
	// MUTATION: the source not checked — a co-signed transaction of someone
	// else's tokens credits this account.
	tx := usdcPaid(20_000_000)
	tx.Meta.PreTokenBalances[0].Owner = strangerAddr
	tx.Meta.PostTokenBalances[0].Owner = strangerAddr
	if got := JudgeCryptoPayment(tx, want(USDCMint, 20_000_000)); got != CryptoWrongSource {
		t.Fatalf("want WRONG_SOURCE, got %q", got)
	}
}

func TestJudge_anotherAssetOrAnotherRecipientIsNamed(t *testing.T) {
	// MUTATION: the mint not compared — 20 ANCHAT units credited as 20 USDC.
	anchat := tokenTx(payerAddr, payerAnchat, AnchatMint, anchatATA, treasury, 20_000_000, quotedAtSec+30)
	if got := JudgeCryptoPayment(anchat, want(USDCMint, 20_000_000)); got != CryptoWrongMint {
		t.Fatalf("ANCHAT for a USDC quote: want WRONG_MINT, got %q", got)
	}
	// SOL to the receiving address for a token quote.
	sol := solTx(payerAddr, treasury, 20_000_000, quotedAtSec+1)
	if got := JudgeCryptoPayment(sol, want(USDCMint, 20_000_000)); got != CryptoWrongMint {
		t.Fatalf("SOL for a USDC quote: want WRONG_MINT, got %q", got)
	}
	// USDC for a SOL quote.
	if got := JudgeCryptoPayment(usdcPaid(5), want(CryptoSolMint, 5)); got != CryptoWrongMint {
		t.Fatalf("USDC for a SOL quote: want WRONG_MINT, got %q", got)
	}
	// The receiving token account named with another mint (an account holds
	// one mint; the node's word is checked, not assumed).
	// MUTATION: the credited balance's mint not compared.
	odd := tokenTx(payerAddr, payerAnchat, AnchatMint, usdcATA, treasury, 20_000_000, quotedAtSec+30)
	if got := JudgeCryptoPayment(odd, want(USDCMint, 20_000_000)); got != CryptoWrongMint {
		t.Fatalf("another mint on the USDC account: want WRONG_MINT, got %q", got)
	}
	// MUTATION: the receiving account not compared — a payment to anyone.
	elsewhere := tokenTx(payerAddr, payerUSDC, USDCMint, "SomeoneElsesAta11111111111111111111111111111", strangerAddr, 20_000_000, quotedAtSec+30)
	if got := JudgeCryptoPayment(elsewhere, want(USDCMint, 20_000_000)); got != CryptoWrongRecipient {
		t.Fatalf("want WRONG_RECIPIENT, got %q", got)
	}
	// The treasury's owner named on a token account that is not its known one.
	notOurs := tokenTx(payerAddr, payerUSDC, USDCMint, "AnotherTreasuryAta111111111111111111111111111", treasury, 20_000_000, quotedAtSec+30)
	if got := JudgeCryptoPayment(notOurs, want(USDCMint, 20_000_000)); got != CryptoWrongRecipient {
		t.Fatalf("an account not the receiving token account: want WRONG_RECIPIENT, got %q", got)
	}
	solElsewhere := solTx(payerAddr, strangerAddr, 5, quotedAtSec+1)
	if got := JudgeCryptoPayment(solElsewhere, want(CryptoSolMint, 5)); got != CryptoWrongRecipient {
		t.Fatalf("SOL elsewhere: want WRONG_RECIPIENT, got %q", got)
	}
}

func TestJudge_aPaymentOutsideTheQuotesWindowIsNotItsPayment(t *testing.T) {
	// MUTATION: no window — a payment made after the price lapsed (or long
	// before the quote) credited at the old price.
	for _, at := range []int64{quotedAtSec + 601, quotedAtSec - 61} {
		tx := tokenTx(payerAddr, payerUSDC, USDCMint, usdcATA, treasury, 20_000_000, at)
		if got := JudgeCryptoPayment(tx, want(USDCMint, 20_000_000)); got != CryptoPaidOutsideQuote {
			t.Fatalf("block time %d: want PAID_OUTSIDE_QUOTE, got %q", at-quotedAtSec, got)
		}
	}
	// The edges are in: the last second of the 10 minutes, and the clock skew.
	for _, at := range []int64{quotedAtSec + 600, quotedAtSec - 60} {
		tx := tokenTx(payerAddr, payerUSDC, USDCMint, usdcATA, treasury, 20_000_000, at)
		if got := JudgeCryptoPayment(tx, want(USDCMint, 20_000_000)); got != "" {
			t.Fatalf("block time %d: in the window, got %q", at-quotedAtSec, got)
		}
	}
}

func TestJudge_aFailedTransactionPaysNothing(t *testing.T) {
	tx := usdcPaid(20_000_000)
	tx.Meta.Err = json.RawMessage(`{"InstructionError":[0,"Custom"]}`)
	if got := JudgeCryptoPayment(tx, want(USDCMint, 20_000_000)); got != CryptoTxFailed {
		t.Fatalf("want TX_FAILED, got %q", got)
	}
}

func TestJudge_aLookupTablesAccountsCountInTheIndexes(t *testing.T) {
	// A v0 transaction whose receiving token account was loaded from a lookup
	// table: the balance index counts past the static keys.
	tx := usdcPaid(20_000_000)
	tx.Transaction.Message.AccountKeys = []string{payerAddr, payerUSDC, tokenProgram}
	raw := `{"writable":["` + usdcATA + `"],"readonly":[]}`
	if err := json.Unmarshal([]byte(`{"loadedAddresses":`+raw+`}`), tx.Meta); err != nil {
		t.Fatal(err)
	}
	tx.Meta.PreTokenBalances[1].AccountIndex = 3
	tx.Meta.PostTokenBalances[1].AccountIndex = 3
	if got := JudgeCryptoPayment(tx, want(USDCMint, 20_000_000)); got != "" {
		t.Fatalf("an ALT-loaded receiving account: got %q", got)
	}
}

func TestQuoteAmount_isTheListPriceToTheUnit(t *testing.T) {
	if a, usd, ok := CryptoQuoteAmount("VIP", "1mo", "USDC", 0); !ok || a != 20_000_000 || usd != 20 {
		t.Fatalf("USDC VIP 1mo: %d %d %v", a, usd, ok)
	}
	// SOL at $160: $5 is 0.03125 SOL; rounded up, never down.
	if a, _, ok := CryptoQuoteAmount("PREMIUM", "1mo", "SOL", 160); !ok || a != 31_250_000 {
		t.Fatalf("SOL: %d", a)
	}
	if a, _, ok := CryptoQuoteAmount("PREMIUM", "1mo", "SOL", 150); !ok || a != 33_333_334 {
		t.Fatalf("SOL rounds up: %d", a)
	}
	// ANCHAT at $0.002: $45 less 20 % is $36, 18 000 ANCHAT.
	if a, _, ok := CryptoQuoteAmount("PREMIUM", "1yr", "ANCHAT", 0.002); !ok || a != 18_000_000_000 {
		t.Fatalf("ANCHAT: %d", a)
	}
	// MUTATION: a price taken whatever it is — zero, negative, or a feed that
	// makes the amount nothing.
	for _, p := range []float64{0, -1, 1e30} {
		if _, _, ok := CryptoQuoteAmount("VIP", "1yr", "SOL", p); ok {
			t.Fatalf("price %v gave an amount", p)
		}
	}
	for _, bad := range [][3]string{{"VIP", "2mo", "USDC"}, {"FREE", "1mo", "USDC"}, {"VIP", "1mo", "BTC"}} {
		if _, _, ok := CryptoQuoteAmount(bad[0], bad[1], bad[2], 1); ok {
			t.Fatalf("%v priced", bad)
		}
	}
}

func TestFetch_theSignatureIsAJSONStringNeverPastedText(t *testing.T) {
	ResetHost()
	value := `x","commitment":"processed`
	FetchSolanaTx("https://node", value)
	if len(Host.HTTPCalls) != 1 {
		t.Fatalf("one call: %v", Host.HTTPCalls)
	}
	var b struct {
		Method string            `json:"method"`
		Params []json.RawMessage `json:"params"`
	}
	if err := json.Unmarshal([]byte(Host.HTTPCalls[0].Body), &b); err != nil || b.Method != "getTransaction" {
		t.Fatalf("body: %s", Host.HTTPCalls[0].Body)
	}
	var first string
	if json.Unmarshal(b.Params[0], &first) != nil || first != value ||
		!strings.Contains(string(b.Params[1]), `"commitment":"confirmed"`) {
		t.Fatalf("params: %s", Host.HTTPCalls[0].Body)
	}
}

// The associated token account, derived for both token programs. The vectors
// are a fixture owner's, computed by an independent implementation (Python,
// big integers) of Solana's find_program_address; the Go derivation was also
// checked against the real receiving address's two token accounts as
// mainnet holds them.
func TestReceivingAccount_derivedForBothTokenPrograms(t *testing.T) {
	const owner = "FU2EyjtT3vbazk95XBr54ijbppMZmKGZew6UqhDVD3x"
	for _, c := range []struct{ mint, want string }{
		{USDCMint, "6T8p449aAfv3rBYvZS1wTgYPGtEaEgke2Vrq1p8ndGSV"},   // classic SPL program
		{AnchatMint, "Ct1bRAhPVD3YtTrCHMbnF5Kp7EeqhvLU8BZCjLUP6d9a"}, // Token-2022 program
	} {
		// MUTATION: ANCHAT derived under the classic program, or the seeds reordered.
		if got, ok := CryptoReceivingAccount(owner, c.mint); !ok || got != c.want {
			t.Fatalf("%s: want %s, got %s", c.mint, c.want, got)
		}
	}
	// Under the wrong program the address is another one.
	if wrong, _ := AssociatedTokenAddress(owner, AnchatMint, splTokenProgram); wrong == "Ct1bRAhPVD3YtTrCHMbnF5Kp7EeqhvLU8BZCjLUP6d9a" {
		t.Fatal("the program is part of the seeds")
	}
	if got, ok := CryptoReceivingAccount(owner, CryptoSolMint); !ok || got != owner {
		t.Fatalf("SOL lands on the address itself: %s", got)
	}
	for _, bad := range [][2]string{{owner, "NotAMint"}, {"not-base58!", USDCMint}, {owner, wrappedSolMint}} {
		if _, ok := CryptoReceivingAccount(bad[0], bad[1]); ok {
			t.Fatalf("%v derived", bad)
		}
	}
}

func TestTreasury_isTheNamespaceSecret_orNothing(t *testing.T) {
	if CryptoTreasurySecret != "CRYPTO_TREASURY_WALLET" {
		t.Fatal("the secret's name")
	}
	ResetHost()
	// MUTATION: a default address when the secret is missing.
	if a, ok := CryptoTreasuryConfigured(); ok || a != "" {
		t.Fatalf("no secret, no address: %q", a)
	}
	for _, bad := range []string{"0xabc", treasury + " ", "1111", treasury + treasury} {
		Host.Secrets[CryptoTreasurySecret] = bad
		if _, ok := CryptoTreasuryConfigured(); ok {
			t.Fatalf("%q taken for an address", bad)
		}
	}
	Host.Secrets[CryptoTreasurySecret] = treasury
	if a, ok := CryptoTreasuryConfigured(); !ok || a != treasury {
		t.Fatalf("the secret's address: %q", a)
	}
}
