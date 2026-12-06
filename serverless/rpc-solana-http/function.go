// rpc-solana-http — raw-HTTP Solana RPC proxy for the @rootwallet-io/root wallet SDK.
//
// Why this exists: the
// SDK's @solana/web3.js Connection (config.rpc.solana) needs a REAL JSON-RPC
// endpoint that returns a raw body — not the Ack envelope the WS rpc-router
// returns. So this is a DISTINCT function from `rpc-solana` (which serves the
// wallet hooks over WS/AckOk): it declares `raw_http_response: true` and uses
// `oh.SetHTTPResponse` to pass the upstream Helius body through verbatim.
//
// WHO MAY USE IT. The Helius key it relays under is paid, and
// the same key verifies every subscription payment, so this is no open relay:
//
//   - the caller is a finished account (the session's JWT, which the SDK sends
//     through getRpcHeaders = gatewayAuthHeaders; the app holds no namespace
//     key), as the EVM and Bitcoin proxies ask (oh.RawWalletCaller). Solana is
//     every tier's chain, so no tier is read;
//   - each request is charged to the account, a batch one unit per element
//     (oh.RawRelayBudgetSpent: 600 an hour, 3000 a day);
//   - a body is at most maxBodyBytes, a batch at most maxBatch requests (above
//     it, refused by name: jsonrpc_batch_too_large);
//   - every request names a method on the allowlist, read from the parsed JSON
//     by its exact key: an object holds exactly the JSON-RPC members (`jsonrpc`,
//     `id`, `method`, `params`), so `"METHOD"` or any other spelling of a member
//     is refused, never matched by Go's case-insensitive field lookup; and what
//     goes upstream is the body RE-SERIALISED from what was checked, so a
//     duplicate key cannot carry one method past the check and another to the
//     node.
//
// The Helius key lives in a namespace secret and never ships in the client bundle.
package main

import (
	"encoding/json"
	"io"
	"os"

	oh "anchat/serverless/oramahost"
)

// maxBodyBytes: the largest request relayed. A wallet's largest is a signed
// transaction (at most 1232 bytes, base64 in sendTransaction) or a
// getMultipleAccounts of a hundred keys (~5 KiB).
const maxBodyBytes = 64 * 1024

// maxBatch: the most requests one batch may carry; each request is charged,
// so a batch of 10 spends 10 units.
const maxBatch = 10

// allowedMethods is the set @solana/web3.js Connection issues for a wallet's
// read + send/confirm flows, plus the Helius DAS methods. Matched exactly: a
// method's name is case-sensitive.
var allowedMethods = map[string]bool{
	"getLatestBlockhash":                true,
	"getRecentBlockhash":                true,
	"getBlockHeight":                    true,
	"getSlot":                           true,
	"getEpochInfo":                      true,
	"getBalance":                        true,
	"getAccountInfo":                    true,
	"getMultipleAccounts":               true,
	"getTokenAccountsByOwner":           true,
	"getTokenAccountBalance":            true,
	"getFeeForMessage":                  true,
	"getMinimumBalanceForRentExemption": true,
	"isBlockhashValid":                  true,
	"sendTransaction":                   true,
	"simulateTransaction":               true,
	"getSignatureStatuses":              true,
	"getSignaturesForAddress":           true,
	"getTransaction":                    true,
	"getParsedTransaction":              true,
	"getHealth":                         true,
	"getVersion":                        true,
	"getGenesisHash":                    true,
	"getAssetsByOwner":                  true,
	"getAssetBatch":                     true,
	"getAsset":                          true,
	"getAssetProof":                     true,
	"searchAssets":                      true,
}

var jsonHeaders = map[string]string{"Content-Type": "application/json"}

// rpcError is the JSON-RPC-shaped refusal; web3.js throws on any non-2xx
// status, so the status is what the SDK acts on.
type rpcError struct {
	JSONRPC string `json:"jsonrpc"`
	ID      *int   `json:"id"`
	Error   struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

func reject(status int, msg string) {
	e := rpcError{JSONRPC: "2.0"}
	e.Error.Code = -32600
	e.Error.Message = msg
	b, err := json.Marshal(e)
	if err != nil {
		oh.LogError("rpc-solana-http: refusal not encoded: " + err.Error())
		oh.SetHTTPResponse(500, jsonHeaders, nil)
		return
	}
	oh.SetHTTPResponse(status, jsonHeaders, b)
}

func main() {
	userID, status, refusal, pass := oh.RawWalletCaller("solana")
	if !pass {
		oh.SetHTTPResponse(status, jsonHeaders, []byte(refusal))
		return
	}

	body, err := io.ReadAll(io.LimitReader(os.Stdin, maxBodyBytes+1))
	if err != nil || len(body) == 0 {
		reject(400, "missing request body")
		return
	}
	if len(body) > maxBodyBytes {
		reject(413, "request body too large")
		return
	}
	// The one reading of a relayed body (oh.CheckJSONRPCBody);
	// a batch above maxBatch is refused by its own name.
	checked := oh.CheckJSONRPCBody(body, maxBatch, oh.AllowedMethods(allowedMethods))
	if checked.Refusal != "" {
		status, refusal := oh.RawJSONRPCRefusal(checked.Refusal, maxBatch)
		oh.SetHTTPResponse(status, jsonHeaders, []byte(refusal))
		return
	}

	// A namespace without the key is told so before anything is charged.
	key, missing := oh.HeliusAPIKey()
	if missing != "" {
		status, refusal := oh.RawMisconfigured(missing)
		oh.SetHTTPResponse(status, jsonHeaders, []byte(refusal))
		return
	}
	// One unit per request the body carries, all or none.
	if status, refusal, pass := oh.RawRelayBudgetSpent(userID, oh.RelayHelius, checked.Requests); !pass {
		oh.SetHTTPResponse(status, jsonHeaders, []byte(refusal))
		return
	}

	resp := oh.HTTPFetch("POST", "https://mainnet.helius-rpc.com/?api-key="+key, jsonHeaders, string(checked.Upstream))
	if resp.Status == 0 {
		reject(502, "upstream fetch failed")
		return
	}

	// Pass the upstream status + body through verbatim — @solana/web3.js sees a
	// real JSON-RPC endpoint.
	oh.SetHTTPResponse(resp.Status, jsonHeaders, []byte(resp.Body))
}
