package oramahost

// THE APK'S CRYPTO PAYMENT, JUDGED ON THE CHAIN.
//
// The APK (`direct` channel) pays for Premium or VIP from AnChat's own wallet in
// USDC, SOL or ANCHAT on Solana mainnet, to the one receiving address the owner
// keeps in the namespace secret CRYPTO_TREASURY_WALLET (CryptoTreasuryConfigured).
// `subscription-crypto-quote` fixes the exact amount (crypto_quotes, migration
// 0318); the app sends exactly that and hands `subscription-crypto-confirm` the
// transaction's signature. This file is the verifier both share, the only one:
//
//   - the price of a plan in each currency (CryptoQuoteAmount): USDC at the list
//     price, SOL and ANCHAT from the live Jupiter price (ANCHAT 20 % off);
//   - the transaction as the node returns it (FetchSolanaTx), at the commitment
//     the old settlement used (`confirmed`);
//   - the judgement (JudgeCryptoPayment), pure: the account's own wallet signed
//     and paid it (fee payer, and the coins or tokens left that wallet), the
//     receiving address got EXACTLY the quoted amount of the quoted asset (its
//     token account for USDC and ANCHAT), in the quote's window. Each refusal has
//     its own name.
//
// No Solana Pay reference is involved: the payer binding replaces it, and the
// account's Solana address is the one every session of it signs in with (the
// sign-in challenge proves it; `wallets` chain SOL, identity.go). Nothing here
// is trusted from the client but the signature and the quote id, and the quote
// is our own row.

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"
)

// CryptoTreasurySecret names the receiving address of every crypto payment: a
// Solana address (base58, 32 bytes) the OPERATOR sets in the namespace's secrets
// source and `pnpm secrets:sync` puts in the namespace, so they can
// change it there. Never written in the code: each quote reads it and records
// the address it named, and its confirm judges the payment against that record.
const CryptoTreasurySecret = "CRYPTO_TREASURY_WALLET"

// ReasonCryptoTreasuryUnconfigured — the refusal of a quote while the namespace
// holds no receiving address, or one that is not a Solana address
// (NAMESPACE_MISCONFIGURED, retryable: it waits for the owner's secret).
const ReasonCryptoTreasuryUnconfigured = "crypto_treasury_unconfigured"

// CryptoTreasuryConfigured is the receiving address the namespace holds, in its
// one spelling; ok=false when it is missing or not base58 for 32 bytes.
func CryptoTreasuryConfigured() (string, bool) {
	return CanonicalSolanaKey(GetSecret("CRYPTO_TREASURY_WALLET"))
}

// CryptoSolMint names the chain's own coin in a quote's `mint` column.
const CryptoSolMint = "SOL"

// wrappedSolMint is how the price feed names SOL.
const wrappedSolMint = "So11111111111111111111111111111111111111112"

// cryptoTokenProgram: the program each accepted mint is a token of. USDC is a
// classic SPL token, ANCHAT a Token-2022 one: its associated token account is
// derived under that program.
var cryptoTokenProgram = map[string]string{
	USDCMint:   splTokenProgram,
	AnchatMint: token2022Program,
}

// CryptoReceivingAccount is where a payment of `mint` to `recipient` lands: the
// address itself for SOL, its associated token account (derived, solanapda.go)
// for USDC and ANCHAT. ok=false for another mint or a recipient that is no key.
func CryptoReceivingAccount(recipient, mint string) (string, bool) {
	if mint == CryptoSolMint {
		return CanonicalSolanaKey(recipient)
	}
	program, known := cryptoTokenProgram[mint]
	if !known {
		return "", false
	}
	return AssociatedTokenAddress(recipient, mint, program)
}

const (
	// CryptoQuoteValidMs: a quote's price holds 10 minutes. A
	// payment made after it is not credited.
	CryptoQuoteValidMs = int64(10 * 60 * 1000)
	// CryptoQuoteConfirmableMs: a quote may be confirmed for 90 minutes, so a
	// payment made in its 10 minutes and confirmed late (the app killed, the
	// network gone) is still credited. Past it the quote is expired.
	CryptoQuoteConfirmableMs = int64(90 * 60 * 1000)
	// cryptoClockSkewSec: a block's time may read a little before the moment
	// the quote was written.
	cryptoClockSkewSec = int64(60)
)

// CryptoAsset is one currency the APK accepts.
type CryptoAsset struct {
	Currency string
	Mint     string // SPL mint, or CryptoSolMint
	Decimals int
}

var cryptoAssets = map[string]CryptoAsset{
	"USDC":   {"USDC", USDCMint, 6},
	"SOL":    {"SOL", CryptoSolMint, 9},
	"ANCHAT": {"ANCHAT", AnchatMint, 6},
}

// CryptoAssetOf is the asset a currency names; ok=false for any other.
func CryptoAssetOf(currency string) (CryptoAsset, bool) {
	a, ok := cryptoAssets[currency]
	return a, ok
}

// The refusals of a payment, each its own fact.
const (
	CryptoRPCUnavailable   = "RPC_UNAVAILABLE"  // the node did not answer: ask again
	CryptoTxNotConfirmed   = "TX_NOT_CONFIRMED" // not on the chain (yet): ask again
	CryptoTxFailed         = "TX_FAILED"        // on the chain, and it failed
	CryptoWrongPayer       = "WRONG_PAYER"      // not signed and paid by the account's wallet
	CryptoPaidOutsideQuote = "PAID_OUTSIDE_QUOTE"
	CryptoWrongRecipient   = "WRONG_RECIPIENT" // nothing reached the receiving address
	CryptoWrongMint        = "WRONG_MINT"      // the receiving address got another asset
	CryptoAmountMismatch   = "AMOUNT_MISMATCH" // it got the asset, not exactly the amount
	CryptoWrongSource      = "WRONG_SOURCE"    // the amount did not leave the account's wallet
)

// CryptoRetryable reports whether a refusal may change on asking again.
func CryptoRetryable(code string) bool {
	return code == CryptoRPCUnavailable || code == CryptoTxNotConfirmed
}

// CryptoQuoteAmount is what a plan costs in `currency`, in its base units, and
// the plan's list price in whole dollars. `tokenUsd` is the live price of the
// currency's coin (ignored for USDC). ok=false for an unknown plan or currency,
// or a price that gives no amount (non-positive, not finite, past 2^53).
func CryptoQuoteAmount(tier, period, currency string, tokenUsd float64) (amount uint64, usd int64, ok bool) {
	usd, okPrice := SubscriptionPriceUSD(tier, period)
	asset, okAsset := CryptoAssetOf(currency)
	if !okPrice || !okAsset {
		return 0, 0, false
	}
	if currency == "USDC" {
		return uint64(usd) * 1_000_000, usd, true
	}
	if !(tokenUsd > 0) || math.IsInf(tokenUsd, 0) {
		return 0, 0, false
	}
	pay := float64(usd)
	if currency == "ANCHAT" {
		pay *= 1 - AnchatDiscount
	}
	// A price that makes the plan less than one unit of the asset is no price.
	raw := pay / tokenUsd * math.Pow10(asset.Decimals)
	units := math.Ceil(raw)
	if math.IsNaN(raw) || raw < 1 || units > float64(uint64(1)<<53) {
		return 0, 0, false
	}
	return uint64(units), usd, true
}

// CryptoPriceMint is the mint the price feed is asked about for `currency`.
func CryptoPriceMint(currency string) string {
	if currency == "SOL" {
		return wrappedSolMint
	}
	if a, ok := CryptoAssetOf(currency); ok {
		return a.Mint
	}
	return ""
}

// JupiterUsdPrice is the live USD price of `mint` (Jupiter's keyless feed, the
// one the old settlement priced ANCHAT with). ok=false on any failure: a quote
// is refused then, never priced by a guess.
func JupiterUsdPrice(mint string) (float64, bool) {
	resp := HTTPFetch("GET", "https://lite-api.jup.ag/price/v3?ids="+mint,
		map[string]string{"Accept": "application/json"}, "")
	if resp.Status != 200 {
		return 0, false
	}
	var parsed map[string]struct {
		UsdPrice float64 `json:"usdPrice"`
	}
	if json.Unmarshal([]byte(resp.Body), &parsed) != nil {
		return 0, false
	}
	entry, ok := parsed[mint]
	if !ok || !(entry.UsdPrice > 0) || math.IsInf(entry.UsdPrice, 0) {
		return 0, false
	}
	return entry.UsdPrice, true
}

// SolanaRPCURL is the mainnet node the namespace reads the chain through, or
// "" with the reason its key is missing (ReasonHeliusAPIKeyMissing).
func SolanaRPCURL() (url, reason string) {
	key, reason := HeliusAPIKey()
	if reason != "" {
		return "", reason
	}
	return "https://mainnet.helius-rpc.com/?api-key=" + key, ""
}

// SolanaTokenBalance is one entry of a transaction's pre/post token balances.
type SolanaTokenBalance struct {
	AccountIndex  int    `json:"accountIndex"`
	Mint          string `json:"mint"`
	Owner         string `json:"owner"`
	UiTokenAmount struct {
		Amount string `json:"amount"`
	} `json:"uiTokenAmount"`
}

// SolanaTx is the part of `getTransaction` (encoding json) the judgement reads.
type SolanaTx struct {
	BlockTime int64 `json:"blockTime"`
	Meta      *struct {
		Err               json.RawMessage      `json:"err"`
		Fee               uint64               `json:"fee"`
		PreBalances       []uint64             `json:"preBalances"`
		PostBalances      []uint64             `json:"postBalances"`
		PreTokenBalances  []SolanaTokenBalance `json:"preTokenBalances"`
		PostTokenBalances []SolanaTokenBalance `json:"postTokenBalances"`
		LoadedAddresses   *struct {
			Writable []string `json:"writable"`
			Readonly []string `json:"readonly"`
		} `json:"loadedAddresses"`
	} `json:"meta"`
	Transaction struct {
		Message struct {
			AccountKeys []string `json:"accountKeys"`
		} `json:"message"`
	} `json:"transaction"`
}

// keys is the transaction's whole account list: the static keys, then those an
// address lookup table loaded (writable, then read-only), the order every
// balance index counts in.
func (tx *SolanaTx) keys() []string {
	keys := tx.Transaction.Message.AccountKeys
	if tx.Meta != nil && tx.Meta.LoadedAddresses != nil {
		la := tx.Meta.LoadedAddresses
		keys = append(append(append([]string{}, keys...), la.Writable...), la.Readonly...)
	}
	return keys
}

type solanaRPCRequest struct {
	JSONRPC string        `json:"jsonrpc"`
	ID      string        `json:"id"`
	Method  string        `json:"method"`
	Params  []interface{} `json:"params"`
}

type solanaTxConfig struct {
	Encoding                       string `json:"encoding"`
	Commitment                     string `json:"commitment"`
	MaxSupportedTransactionVersion int    `json:"maxSupportedTransactionVersion"`
}

// SolanaTxRequestBody is the node request for `sig`: built by json.Marshal, so
// the signature is a JSON string inside it and never pasted text.
func SolanaTxRequestBody(sig string) (string, error) {
	b, err := json.Marshal(solanaRPCRequest{JSONRPC: "2.0", ID: "tx", Method: "getTransaction",
		Params: []interface{}{sig, solanaTxConfig{Encoding: "json", Commitment: "confirmed", MaxSupportedTransactionVersion: 0}}})
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// FetchSolanaTx reads transaction `sig` (its canonical spelling) at
// `confirmed`. code is "" with the transaction, CryptoTxNotConfirmed when the
// node knows none (yet), CryptoRPCUnavailable when it did not answer usably.
func FetchSolanaTx(rpcURL, sig string) (*SolanaTx, string) {
	body, err := SolanaTxRequestBody(sig)
	if err != nil {
		LogError("crypto payment: getTransaction body: " + err.Error())
		return nil, CryptoRPCUnavailable
	}
	resp := HTTPFetch("POST", rpcURL, map[string]string{"Content-Type": "application/json"}, body)
	if resp.Status != 200 {
		return nil, CryptoRPCUnavailable
	}
	var parsed struct {
		Result *SolanaTx       `json:"result"`
		Error  json.RawMessage `json:"error"`
	}
	if json.Unmarshal([]byte(resp.Body), &parsed) != nil {
		return nil, CryptoRPCUnavailable
	}
	if e := strings.TrimSpace(string(parsed.Error)); e != "" && e != "null" {
		return nil, CryptoRPCUnavailable
	}
	if parsed.Result == nil || parsed.Result.Meta == nil {
		return nil, CryptoTxNotConfirmed
	}
	return parsed.Result, ""
}

// CryptoPaymentWant is what one quote asks to be paid.
type CryptoPaymentWant struct {
	Payer string // the account's Solana identity
	// The receiving address the quote named, and the account that must be
	// credited (itself for SOL, its token account for the mint).
	Recipient        string
	ReceivingAccount string
	Mint             string // an SPL mint, or CryptoSolMint
	Amount           uint64 // base units, exactly
	// The window the payment's block time must fall in, in seconds: from the
	// quote's creation (less the clock skew) to its last valid moment.
	NotBeforeSec int64
	NotAfterSec  int64
}

// CryptoWantOf is the want of a quote row's fields.
func CryptoWantOf(payer, recipient, mint, amount string, createdAtMs, validUntilMs int64) (CryptoPaymentWant, bool) {
	n, err := strconv.ParseUint(amount, 10, 64)
	if err != nil || n == 0 {
		return CryptoPaymentWant{}, false
	}
	account, ok := CryptoReceivingAccount(recipient, mint)
	if !ok {
		return CryptoPaymentWant{}, false
	}
	return CryptoPaymentWant{
		Payer: payer, Recipient: recipient, ReceivingAccount: account, Mint: mint, Amount: n,
		NotBeforeSec: createdAtMs/1000 - cryptoClockSkewSec,
		NotAfterSec:  validUntilMs / 1000,
	}, true
}

// JudgeCryptoPayment is whether `tx` pays `w`: "" when it does, else the
// refusal's code. Pure.
func JudgeCryptoPayment(tx *SolanaTx, w CryptoPaymentWant) string {
	if tx == nil || tx.Meta == nil {
		return CryptoTxNotConfirmed
	}
	if e := strings.TrimSpace(string(tx.Meta.Err)); e != "" && e != "null" {
		return CryptoTxFailed
	}
	keys := tx.keys()
	// The fee payer is the first static key and a signer: the account's wallet
	// signed this transaction.
	if len(tx.Transaction.Message.AccountKeys) == 0 || keys[0] != w.Payer {
		return CryptoWrongPayer
	}
	if tx.BlockTime <= 0 {
		return CryptoTxNotConfirmed
	}
	if tx.BlockTime < w.NotBeforeSec || tx.BlockTime > w.NotAfterSec {
		return CryptoPaidOutsideQuote
	}
	if w.Mint == CryptoSolMint {
		return judgeSolPayment(tx, keys, w)
	}
	return judgeTokenPayment(tx, keys, w)
}

// lamportDelta is the change of account i's lamports, ok=false when the
// transaction states none for it.
func lamportDelta(tx *SolanaTx, i int) (pre, post uint64, ok bool) {
	if i < 0 || i >= len(tx.Meta.PreBalances) || i >= len(tx.Meta.PostBalances) {
		return 0, 0, false
	}
	return tx.Meta.PreBalances[i], tx.Meta.PostBalances[i], true
}

func keyIndex(keys []string, k string) int {
	for i, v := range keys {
		if v == k {
			return i
		}
	}
	return -1
}

// treasuryGotOtherAsset: the receiving address gained something that is not
// `mint` (another token, or SOL for a token quote) — the payment was made in
// the wrong asset.
func treasuryGotOtherAsset(tx *SolanaTx, keys []string, recipient, mint string) bool {
	if mint != CryptoSolMint {
		if pre, post, ok := lamportDelta(tx, keyIndex(keys, recipient)); ok && post > pre {
			return true
		}
	}
	for _, b := range tx.Meta.PostTokenBalances {
		if b.Owner != recipient || b.Mint == mint {
			continue
		}
		post, _ := strconv.ParseUint(b.UiTokenAmount.Amount, 10, 64)
		if post > tokenBalanceAt(tx.Meta.PreTokenBalances, b.AccountIndex, b.Mint) {
			return true
		}
	}
	return false
}

// tokenBalanceAt is the amount of `mint` account `index` held (0 when the list
// names none: an account the transaction created).
func tokenBalanceAt(list []SolanaTokenBalance, index int, mint string) uint64 {
	for _, b := range list {
		if b.AccountIndex == index && b.Mint == mint {
			n, _ := strconv.ParseUint(b.UiTokenAmount.Amount, 10, 64)
			return n
		}
	}
	return 0
}

func judgeSolPayment(tx *SolanaTx, keys []string, w CryptoPaymentWant) string {
	pre, post, ok := lamportDelta(tx, keyIndex(keys, w.Recipient))
	if !ok || post <= pre {
		if treasuryGotOtherAsset(tx, keys, w.Recipient, w.Mint) {
			return CryptoWrongMint
		}
		return CryptoWrongRecipient
	}
	if post-pre != w.Amount {
		return CryptoAmountMismatch
	}
	// The amount and the fee, and nothing else, left the account's wallet.
	payerPre, payerPost, ok := lamportDelta(tx, 0)
	if !ok || payerPost > payerPre || payerPre-payerPost != w.Amount+tx.Meta.Fee {
		return CryptoWrongSource
	}
	return ""
}

func judgeTokenPayment(tx *SolanaTx, keys []string, w CryptoPaymentWant) string {
	ata := w.ReceivingAccount
	credited := -1
	var post uint64
	for _, b := range tx.Meta.PostTokenBalances {
		if b.Mint == w.Mint && b.Owner == w.Recipient &&
			b.AccountIndex >= 0 && b.AccountIndex < len(keys) && keys[b.AccountIndex] == ata {
			post, _ = strconv.ParseUint(b.UiTokenAmount.Amount, 10, 64)
			credited = b.AccountIndex
			break
		}
	}
	var pre uint64
	if credited >= 0 {
		pre = tokenBalanceAt(tx.Meta.PreTokenBalances, credited, w.Mint)
	}
	if credited < 0 || post <= pre {
		if treasuryGotOtherAsset(tx, keys, w.Recipient, w.Mint) {
			return CryptoWrongMint
		}
		return CryptoWrongRecipient
	}
	if post-pre != w.Amount {
		return CryptoAmountMismatch
	}
	// The tokens left the account's wallet: what its token accounts of this
	// mint held fell by exactly the amount.
	var payerPre, payerPost uint64
	for _, b := range tx.Meta.PreTokenBalances {
		if b.Owner == w.Payer && b.Mint == w.Mint {
			n, _ := strconv.ParseUint(b.UiTokenAmount.Amount, 10, 64)
			payerPre += n
		}
	}
	for _, b := range tx.Meta.PostTokenBalances {
		if b.Owner == w.Payer && b.Mint == w.Mint {
			n, _ := strconv.ParseUint(b.UiTokenAmount.Amount, 10, 64)
			payerPost += n
		}
	}
	if payerPost > payerPre || payerPre-payerPost != w.Amount {
		return CryptoWrongSource
	}
	return ""
}
