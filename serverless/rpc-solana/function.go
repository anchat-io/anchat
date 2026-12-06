// rpc-solana — AnChat-owned Solana proxy (handler for op `rpc.solana`).
//
// Why this exists: the Helius API key must NOT ship in the
// mobile bundle. This function holds the key in a NAMESPACE secret
// (HELIUS_API_KEY) and forwards two tightly-scoped upstreams, returning the
// upstream response body verbatim. The client invokes it through the
// authenticated WS (per-user JWT), so a scraped namespace api_key alone cannot
// reach it.
//
// Request envelope (from src/features/wallet/rpc/walletRpc.ts):
//
//	{ "endpoint": "rpc",   "body": <JSON-RPC request object> }   // mainnet.helius-rpc.com
//	{ "endpoint": "parse", "body": { "transactions": [...] } }   // api.helius.xyz/v0/transactions
//
// Response: AckOk(<raw upstream body>) — passed through verbatim (object for
// rpc, array for parse) so the client reads it exactly as the old direct fetch.
//
// Auth: per-user JWT (oh.JwtSubjectUserID). For the "rpc" endpoint the JSON-RPC
// method is allowlisted so the proxy can never be an open relay; "parse" is a
// fixed enhanced-transactions endpoint with no method to gate.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

type request struct {
	Endpoint string          `json:"endpoint"`
	Body     json.RawMessage `json:"body"`
	// Mints is used only by the "prices" endpoint (token-price resolution).
	Mints []string `json:"mints"`
}

// reasonRPCRefused — an "rpc" body refused: not one JSON-RPC request object
// holding exactly its members by their exact names, or a method off the list.
const reasonRPCRefused = "rpc_method_not_allowed"

// allowedMethods is the exact read-only set our wallet hooks + NFT verification
// call. Anything else is rejected.
var allowedMethods = map[string]bool{
	"getBalance":              true,
	"getAssetsByOwner":        true,
	"getAssetBatch":           true,
	"getSignaturesForAddress": true,
	"getTokenAccountsByOwner": true,
	"searchAssets":            true,
	// Where a send this device made stands (the pending-tx watcher).
	"getSignatureStatuses": true,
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

	// Token-price resolution (server-side aggregation: Jupiter v3 -> DexScreener,
	// cache-first 45s). This is the ONLY price source the client uses for Solana
	// tokens whose Helius price_info (already in the proxied getAssetsByOwner
	// response) is absent — no third-party price API on the client. Distinct from
	// the Helius proxy endpoints below: no Helius key / body needed.
	if req.Endpoint == "prices" {
		// Charged to the caller's prices budget when it goes past the cache.
		oh.AckTokenPrices(caller, "solana", req.Mints)
		return
	}

	if len(req.Body) == 0 {
		oh.AckError("VALIDATION_FAILED", "missing body", false)
		return
	}

	var url string
	// upstream is what goes to Helius: the checked request for "rpc", the
	// body as sent for "parse" (a fixed endpoint, no method to gate).
	upstream := []byte(req.Body)
	switch req.Endpoint {
	case "rpc":
		// One request object, read by exact key, and what goes upstream is the
		// object re-serialised from what was checked: a
		// differently-cased or duplicate `method` no longer carries an
		// unlisted method past the allowlist. No batch: the hooks send none.
		checked, ok := oh.CheckedJSONRPC(req.Body, 0, oh.AllowedMethods(allowedMethods))
		if !ok {
			oh.AckReason("AUTH_FORBIDDEN", reasonRPCRefused, false, nil)
			return
		}
		upstream = checked
		url = "https://mainnet.helius-rpc.com/?api-key="
	case "parse":
		url = "https://api.helius.xyz/v0/transactions?api-key="
	default:
		oh.AckError("VALIDATION_FAILED", "unsupported endpoint", false)
		return
	}

	// A namespace without the key is told so before anything is charged.
	key, missing := oh.HeliusAPIKey()
	if missing != "" {
		oh.AckMisconfigured(missing)
		return
	}
	// Charged to the account's Helius budget, the one rpc-solana-http spends: one budget per upstream key, whichever door reaches it.
	// After the request is checked (a refused one costs nothing upstream) and
	// before anything goes upstream.
	if !oh.AckRelayBudgetSpent(caller, oh.RelayHelius) {
		return
	}
	url += key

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

	// Pass the upstream body through verbatim as the result.
	oh.AckOk(json.RawMessage(resp.Body))
}
