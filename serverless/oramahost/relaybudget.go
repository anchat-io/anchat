package oramahost

import "strconv"

// ONE BUDGET PER UPSTREAM KEY, SHARED BY EVERY ENTRY TO IT.
//
// The wallet's proxies relay under the namespace's paid keys: Helius (the key
// payment settlement and the NFT tier reconcile verify with), Alchemy and the
// Blockstream Esplora API. What a budget protects is the KEY, so an account is
// charged per key, not per door: rpc-solana (the socket op) and rpc-solana-http
// (the SDK's raw door) spend one Helius budget, rpc-evm and rpc-evm-http one
// Alchemy budget, rpc-btc-http the Esplora one. Before, only rpc-solana-http
// charged, and the other door to the same key relayed with no budget at all.
//
// An honest wallet makes a handful of requests per screen and a few dozen per
// send (blockhash, simulate, send, then status polls; a Bitcoin ledger scan is
// about 40 probes). 600 an hour leaves that room many times over and bounds a
// script to 3000 a day. Starting values, configuration, not protocol: change
// them here, in one place. The rows are the lookups' table and statement under
// a key of each provider's own (userlookups.go), stamped to the minute
// (minuteStamp: when an account used its wallet, no finer than
// the delivery plane's stamps); they end with the account (account-vanish,
// RelayBudgetRowKeys).

// RelayProvider names an upstream key a budget protects.
type RelayProvider string

const (
	// RelayHelius: rpc-solana and rpc-solana-http (and a finished account's
	// nft-verify scan).
	RelayHelius RelayProvider = "helius"
	// RelayAlchemy: rpc-evm and rpc-evm-http.
	RelayAlchemy RelayProvider = "alchemy"
	// RelayEsplora: rpc-btc-http.
	RelayEsplora RelayProvider = "esplora"
	// RelayPrices: the `prices` endpoint of rpc-solana and rpc-evm, when it goes
	// past the cache (FetchTokenPrices). Jupiter and DexScreener take no key,
	// but every account reaches them from the gateway's one egress, so what
	// this budget protects is the namespace's standing there (it was the one wallet relay with no
	// budget).
	RelayPrices RelayProvider = "prices"
)

// RelayProviders is every provider, in a fixed order.
var RelayProviders = []RelayProvider{RelayHelius, RelayAlchemy, RelayEsplora, RelayPrices}

const (
	// RelayRequestsPerHour: requests an account may relay to one provider in any
	// rolling hour.
	RelayRequestsPerHour = 600
	// relayRequestsPerDay: the day window the shared statement also counts.
	relayRequestsPerDay = 3000
)

// ReasonWalletRelayBudget — the reason of a RATE_LIMITED wallet relay over its
// provider's budget, with `retry_after` (seconds). The wallet keeps what it
// shows and asks again at that time. Apart from the call signaling relay's
// `relay_budget` (mailboxbudget.go): two facts, two names.
const ReasonWalletRelayBudget = "wallet_relay_budget"

// RelayBudgetRowKey is the caller_user_id the account's rows for `p` carry.
// Helius keeps the key its budget always had (`solana-relay:`), so the rows an
// account spent before this change still count. User ids are UUIDs, so no id
// spells a prefix.
func RelayBudgetRowKey(userID string, p RelayProvider) string {
	switch p {
	case RelayHelius:
		return "solana-relay:" + userID
	case RelayAlchemy:
		return "relay-alchemy:" + userID
	case RelayEsplora:
		return "relay-esplora:" + userID
	case RelayPrices:
		return "relay-prices:" + userID
	}
	panic("RelayBudgetRowKey: unknown provider " + string(p))
}

// RelayBudgetRowKeys is every relay budget key of the account, for the vanish
// that deletes them with it.
func RelayBudgetRowKeys(userID string) []string {
	keys := make([]string, 0, len(RelayProviders))
	for _, p := range RelayProviders {
		keys = append(keys, RelayBudgetRowKey(userID, p))
	}
	return keys
}

// SolanaRelayBudgetRowKey is the Helius key's rows (RelayBudgetRowKey), as the
// vanish has always named them.
func SolanaRelayBudgetRowKey(userID string) string { return RelayBudgetRowKey(userID, RelayHelius) }

// relayBudgetSpent charges `units` relayed requests to the account's budget
// for `p`, all or none, in one statement (spendUnits): a JSON-RPC batch is as
// many upstream requests as it has elements, and is charged that many (a
// batch of 100 cost one unit, so 600 batches an hour were 60,000
// requests under our key).
func relayBudgetSpent(userID string, p RelayProvider, units int) (retryAfter int, allowed bool, err error) {
	return spendUnits(RelayBudgetRowKey(userID, p), units, RelayRequestsPerHour, relayRequestsPerDay)
}

// RawRelayBudgetSpent charges `units` relayed requests (a single request is 1,
// a batch its element count, JSONRPCBody.Requests) to the account's budget for
// `p`, for a raw-HTTP proxy. pass is true when it may go on; otherwise the proxy
// answers `status` with `body` (JSON-RPC-shaped like RawWalletGate's refusals):
// 429 RATE_LIMITED with `retry_after` (seconds) over budget, 503 STORAGE_ERROR
// when the budget could not be read or written — never "allowed" on a failure.
func RawRelayBudgetSpent(userID string, p RelayProvider, units int) (status int, body string, pass bool) {
	retryAfter, allowed, err := relayBudgetSpent(userID, p, units)
	return rawBudgetAnswer("relay "+string(p), retryAfter, allowed, err)
}

// AckRelayBudgetSpent is RawRelayBudgetSpent of one request for a function
// that speaks the Ack envelope (rpc-solana, rpc-evm: they relay no batch): over
// budget it has answered RATE_LIMITED `wallet_relay_budget` with `retry_after`,
// a host failure as one.
func AckRelayBudgetSpent(userID string, p RelayProvider) bool {
	retryAfter, allowed, err := relayBudgetSpent(userID, p, 1)
	return ackBudget("relay "+string(p)+": step:budget_failed", ReasonWalletRelayBudget, retryAfter, allowed, err)
}

// rawBudgetAnswer is a raw-HTTP proxy's answer to a budget spend: pass, 429
// RATE_LIMITED with `retry_after`, or 503 STORAGE_ERROR on a failure.
func rawBudgetAnswer(context string, retryAfter int, allowed bool, err error) (status int, body string, pass bool) {
	if err != nil {
		LogError(context + ": step:budget_failed: " + err.Error())
		return 503, rawRefusal("STORAGE_ERROR", "budget unavailable"), false
	}
	if !allowed {
		return 429, `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"rate limited",` +
			`"data":{"code":"RATE_LIMITED","retry_after":` + strconv.Itoa(retryAfter) + `}}}`, false
	}
	return 0, "", true
}
