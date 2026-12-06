// rpc-evm — AnChat-owned EVM JSON-RPC proxy (handler for op `rpc.evm`).
//
// Why this exists: the Alchemy API key must NOT ship in the
// mobile bundle. This function holds the key in a NAMESPACE secret
// (ALCHEMY_API_KEY) and forwards a tightly-allowlisted set of read-only
// JSON-RPC methods to Alchemy, returning the upstream response body verbatim.
// The client invokes it through the authenticated WS (per-user JWT), so a
// scraped namespace api_key alone cannot reach it.
//
// Request envelope (from src/features/wallet/rpc/walletRpc.ts):
//
//	{ "chain": "ethereum" | "base", "body": <JSON-RPC request object> }   // endpoint "" / "rpc"
//	{ "chain": "...", "endpoint": "nftsByOwner", "owner": "0x..", "page_key": "" }
//	{ "chain": "...", "endpoint": "tokensByOwner", "owner": "0x.." }      // Data API balances
//
// Response: AckOk(<raw upstream response>) — passed through verbatim so the
// client reads `.result` (JSON-RPC) / `.ownedNfts` (NFT v3) exactly as from a
// direct fetch.
//
// Auth: per-user JWT (oh.JwtSubjectUserID). Method allowlist enforced so the
// proxy can never be used as an open relay.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

type request struct {
	Chain string `json:"chain"`
	// Endpoint selects the upstream surface: "" / "rpc" → Alchemy JSON-RPC (Body),
	// "nftsByOwner" → Alchemy NFT v3 getNFTsForOwner (Owner + PageKey). Defaults to rpc.
	Endpoint string          `json:"endpoint"`
	Body     json.RawMessage `json:"body"`
	Owner    string          `json:"owner"`
	PageKey  string          `json:"page_key"`
	// Mints is used only by the "prices" endpoint (token-price resolution).
	Mints []string `json:"mints"`
}

// reasonRPCRefused — a body refused: not one JSON-RPC request object holding
// exactly its members by their exact names, or a method off the list.
const reasonRPCRefused = "rpc_method_not_allowed"

// allowedMethods is the exact set our wallet hooks call. Anything else is
// rejected — the proxy is not a general-purpose relay.
var allowedMethods = map[string]bool{
	"eth_getBalance":            true,
	"alchemy_getTokenBalances":  true,
	"alchemy_getAssetTransfers": true,
	// Where a send this device made stands (the pending-tx
	// watcher): its receipt, the transaction as the node knows it (its nonce),
	// and the sender's confirmed nonce — the proof a send was replaced.
	"eth_getTransactionReceipt": true,
	"eth_getTransactionByHash":  true,
	"eth_getTransactionCount":   true,
}

// alchemyHost maps a chain name to its Alchemy subdomain. The key is appended
// from the namespace secret server-side; the client never sees it.
var alchemyHost = map[string]string{
	"ethereum": "eth-mainnet",
	"base":     "base-mainnet",
}

// isEvmAddress reports whether s is a 0x-prefixed 20-byte hex address.
func isEvmAddress(s string) bool {
	if len(s) != 42 || s[0] != '0' || (s[1] != 'x' && s[1] != 'X') {
		return false
	}
	for _, c := range s[2:] {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
			return false
		}
	}
	return true
}

// isURLSafeToken reports whether s contains only URL-safe token characters
// (Alchemy's opaque pageKey charset) — no query-delimiters that could inject.
func isURLSafeToken(s string) bool {
	for _, c := range s {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') ||
			(c >= 'A' && c <= 'Z') || c == '-' || c == '_' || c == '=' || c == '.') {
			return false
		}
	}
	return true
}

// tokensNetworkFailure reads the Data API answer for a failed network. Alchemy
// answers 200 with `error.partialErrors[{network,message}]` when a network
// failed; the network we asked for (wanted) is named when it is among them.
// An `error` with no partialErrors is a failure all the same, of the network
// asked. A body that is not JSON is a failure too: the caller must never pass
// on bytes it could not read.
func tokensNetworkFailure(body, wanted string) (bool, string) {
	var probe struct {
		Error *struct {
			PartialErrors []struct {
				Network string `json:"network"`
			} `json:"partialErrors"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(body), &probe); err != nil {
		return true, wanted
	}
	if probe.Error == nil {
		return false, ""
	}
	for _, pe := range probe.Error.PartialErrors {
		if pe.Network == wanted {
			return true, pe.Network
		}
	}
	return true, wanted
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}

	// Per-user identity required — never the shared namespace api_key alone.
	// Only an account whose signup finished: this spends our
	// resources on the caller's behalf.
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	host, ok := alchemyHost[req.Chain]
	if !ok {
		oh.AckError("VALIDATION_FAILED", "unsupported chain", false)
		return
	}

	// Ethereum and Base are Premium and VIP; a Free account's
	// wallet is Solana only. Read for the caller strictly: a failed tier read is a
	// retryable refusal, never a guess at Free (which would lock a paid account) or
	// at paid (which would spend Alchemy on a Free one). The client maps TIER_GATE
	// to the chain's locked state and the upgrade modal.
	tier, ok := oh.ResolveTierStrict(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the caller's tier", true)
		return
	}
	if !oh.WalletChainUnlocked(tier, req.Chain) {
		oh.AckError("TIER_GATE", "this wallet needs Premium or VIP", false)
		return
	}

	// Token-price resolution (server-side aggregation: DexScreener, cache-first
	// 45s) — the EVM twin of rpc-solana's "prices" endpoint, for tokens the
	// Alchemy Data API (tokensByOwner) did not price. req.Chain is already
	// validated to ethereum/base above, which DexScreener accepts as the chainId.
	if req.Endpoint == "prices" {
		// Charged to the caller's prices budget when it goes past the cache.
		oh.AckTokenPrices(caller, req.Chain, req.Mints)
		return
	}

	// Tokens-by-owner (Alchemy Data API `assets/tokens/by-address`) — returns ALL
	// of the address's token balances WITH metadata AND prices in one call. Powers
	// the wallet's "other tokens" list: any received token shows (not just a curated
	// allowlist), and `verified` is decided by whether the token has a real market
	// price (Alchemy only prices genuine tokens → no-price ≈ spam). Mirrors the
	// Solana price-as-verified model. Note this hits api.g.alchemy.com (Data API),
	// NOT the per-chain <host>.g.alchemy.com JSON-RPC host — the network goes in the
	// body, so `host` is unused here.
	if req.Endpoint == "tokensByOwner" {
		if !isEvmAddress(req.Owner) {
			oh.AckError("VALIDATION_FAILED", "invalid owner", false)
			return
		}
		key, missing := oh.AlchemyAPIKey()
		if missing != "" {
			oh.AckMisconfigured(missing)
			return
		}
		if !oh.AckRelayBudgetSpent(caller, oh.RelayAlchemy) {
			return
		}
		// `host` (resolved + validated above) is the Data API network slug too
		// (eth-mainnet / base-mainnet) — reuse it instead of a second map.
		body := `{"addresses":[{"address":"` + req.Owner + `","networks":["` + host +
			`"]}],"withMetadata":true,"withPrices":true}`
		resp := oh.HTTPFetch("POST",
			"https://api.g.alchemy.com/data/v1/"+key+"/assets/tokens/by-address",
			map[string]string{"Content-Type": "application/json", "Accept": "application/json"},
			body)
		if resp.Status == 0 {
			oh.AckError("SERVER_ERROR", "upstream fetch failed", true)
			return
		}
		if resp.Status == 429 {
			oh.AckError("RATE_LIMITED", "upstream rate limited", true)
			return
		}
		if resp.Status >= 500 {
			oh.AckError("SERVER_ERROR", "upstream server error", true)
			return
		}
		if resp.Status >= 400 {
			oh.AckError("SERVER_ERROR", "upstream client error", false)
			return
		}
		if resp.Body == "" {
			oh.AckError("SERVER_ERROR", "empty upstream body", true)
			return
		}
		// HTTP 200 does not mean the network answered: Alchemy's Data API reports a
		// failed network in a top-level `error` with `partialErrors` (one entry per
		// network; https://www.alchemy.com/docs/data/portfolio-apis/portfolio-api-endpoints/portfolio-api-endpoints/get-tokens-by-address),
		// beside a `data.tokens` that is then empty. Passed through, that read as
		// "this address holds nothing" — a failure and an empty wallet in the same
		// bytes. It is a named, retryable error for the chain.
		if failed, network := tokensNetworkFailure(resp.Body, host); failed {
			oh.AckError("UPSTREAM_PARTIAL", "token balances failed on network "+network, true)
			return
		}
		oh.AckOk(json.RawMessage(resp.Body))
		return
	}

	// NFT-by-owner (Alchemy NFT v3 REST) — the EVM mirror of the Solana
	// `getAssetsByOwner` path. NFTs are PUBLIC on-chain data read by ADDRESS, so
	// the gallery never needs a wallet unlock. Returns the upstream body
	// verbatim; the client (fetchEvmNftsByOwner) maps `ownedNfts` → WalletNft.
	if req.Endpoint == "nftsByOwner" {
		// owner + page_key are interpolated into the upstream URL, so validate them
		// to a strict charset (defense-in-depth: no query-param injection even if a
		// future Alchemy pageKey format changes). owner is an EVM address; pageKey
		// is an opaque URL-safe token.
		if !isEvmAddress(req.Owner) {
			oh.AckError("VALIDATION_FAILED", "invalid owner", false)
			return
		}
		if req.PageKey != "" && !isURLSafeToken(req.PageKey) {
			oh.AckError("VALIDATION_FAILED", "invalid page_key", false)
			return
		}
		key, missing := oh.AlchemyAPIKey()
		if missing != "" {
			oh.AckMisconfigured(missing)
			return
		}
		if !oh.AckRelayBudgetSpent(caller, oh.RelayAlchemy) {
			return
		}
		// excludeFilters[]=SPAM is percent-encoded so the Go URL parser accepts the
		// array-param brackets. The owner is a hex address (query-safe).
		url := "https://" + host + ".g.alchemy.com/nft/v3/" + key +
			"/getNFTsForOwner?owner=" + req.Owner +
			"&withMetadata=true&pageSize=100&excludeFilters%5B%5D=SPAM"
		if req.PageKey != "" {
			url += "&pageKey=" + req.PageKey
		}
		resp := oh.HTTPFetch("GET", url, map[string]string{"Accept": "application/json"}, "")
		if resp.Status == 0 {
			oh.AckError("SERVER_ERROR", "upstream fetch failed", true)
			return
		}
		if resp.Status == 429 {
			oh.AckError("RATE_LIMITED", "upstream rate limited", true)
			return
		}
		if resp.Status >= 500 {
			oh.AckError("SERVER_ERROR", "upstream server error", true)
			return
		}
		if resp.Status >= 400 {
			oh.AckError("SERVER_ERROR", "upstream client error", false)
			return
		}
		if resp.Body == "" {
			oh.AckError("SERVER_ERROR", "empty upstream body", true)
			return
		}
		oh.AckOk(json.RawMessage(resp.Body))
		return
	}

	if len(req.Body) == 0 {
		oh.AckError("VALIDATION_FAILED", "missing body", false)
		return
	}

	// Allowlist the JSON-RPC method: one request object, read by exact key, and
	// what goes upstream is the object re-serialised from what was checked — a differently-cased or duplicate `method` no longer
	// carries an unlisted method past the allowlist. No batch: the hooks send
	// none.
	upstream, ok := oh.CheckedJSONRPC(req.Body, 0, oh.AllowedMethods(allowedMethods))
	if !ok {
		oh.AckReason("AUTH_FORBIDDEN", reasonRPCRefused, false, nil)
		return
	}

	// A namespace without the key is told so before anything is charged.
	key, missing := oh.AlchemyAPIKey()
	if missing != "" {
		oh.AckMisconfigured(missing)
		return
	}
	// Every endpoint that reaches Alchemy is charged to the account's Alchemy
	// budget, the one rpc-evm-http spends: one budget per upstream
	// key, whichever door or endpoint reaches it. After the request is checked
	// and before anything goes upstream; "prices" reaches no Alchemy key.
	if !oh.AckRelayBudgetSpent(caller, oh.RelayAlchemy) {
		return
	}

	url := "https://" + host + ".g.alchemy.com/v2/" + key

	// Direct gateway->provider fetch. The user IP is already hidden behind the
	// shared gateway. Swap to oh.AnyoneFetch for an extra exit-IP hop once the
	// Anyone proxy is confirmed stable on the test namespace's gateway nodes
	// (devnet Anyone routing has shown ~15s timeouts — see the open platform issues).
	resp := oh.HTTPFetch("POST", url, map[string]string{"Content-Type": "application/json"}, string(upstream))

	if resp.Status == 0 {
		oh.AckError("SERVER_ERROR", "upstream fetch failed", true)
		return
	}
	if resp.Status == 429 {
		oh.AckError("RATE_LIMITED", "upstream rate limited", true)
		return
	}
	if resp.Status >= 500 {
		oh.AckError("SERVER_ERROR", "upstream server error", true)
		return
	}
	if resp.Status >= 400 {
		// 4xx (non-429): permanent client/input error — retrying won't help.
		oh.AckError("SERVER_ERROR", "upstream client error", false)
		return
	}
	if resp.Body == "" {
		oh.AckError("SERVER_ERROR", "empty upstream body", true)
		return
	}

	// Pass the upstream JSON-RPC response through verbatim as the result.
	oh.AckOk(json.RawMessage(resp.Body))
}
