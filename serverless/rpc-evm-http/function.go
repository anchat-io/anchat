// rpc-evm-http — raw-HTTP EVM JSON-RPC proxy for the @rootwallet-io/root wallet SDK.
//
// Twin of rpc-solana-http, for EVM. The SDK's ethers Connection (config.rpc.
// ethereum / base) needs a REAL JSON-RPC endpoint that returns a raw body — not
// the Ack envelope the WS `rpc.evm` op returns to the wallet hooks. So this is a
// DISTINCT function: it declares `raw_http_response: true` and uses
// `oh.SetHTTPResponse` to pass the upstream Alchemy body through verbatim.
//
// One function serves BOTH EVM chains (ethereum + base). The client cannot read
// request headers/query in a raw_http function (oramahost exposes only stdin),
// so the chain is carried IN THE BODY: the SDK's custom `fetch` wraps
// the bare JSON-RPC as `{ "chain": "...", "rpc": <jsonrpc> }`. This mirrors how
// the WS `rpc-evm` op already takes `{ chain, body }` for both chains.
//
// Auth: the session's JWT (the app holds no namespace key): the
// SDK's custom fetch sends it with gatewayFetch, which renews a 401 and replays,
// so a session mid-refresh does not fail the wallet. The caller must be a
// finished account on Premium or VIP (Ethereum and Base are
// paid chains; a Free account's wallet is Solana only), checked before anything
// is sent upstream. The paid Alchemy KEY lives in a namespace secret (GetSecret)
// and never ships in the bundle; the method allowlist below bounds abuse to read
// + the wallet's own send flow.
package main

import (
	"encoding/json"
	"io"
	"os"

	oh "anchat/serverless/oramahost"
)

// envelope is the client-injected wrapper (SDK custom fetch). `rpc` is the bare
// JSON-RPC request (single object or batch array) ethers would have POSTed.
type envelope struct {
	Chain string          `json:"chain"`
	RPC   json.RawMessage `json:"rpc"`
}

// alchemyHost maps a chain name to its Alchemy subdomain.
var alchemyHost = map[string]string{
	"ethereum": "eth-mainnet",
	"base":     "base-mainnet",
}

// allowedMethods is the exact set the SDK's ethers Connection issues for a
// wallet's read + send/confirm flows. Anything else is rejected so the proxy is
// never an arbitrary-method relay.
var allowedMethods = map[string]bool{
	"eth_chainId":               true,
	"eth_blockNumber":           true,
	"eth_getBalance":            true,
	"eth_getCode":               true,
	"eth_call":                  true,
	"eth_estimateGas":           true,
	"eth_gasPrice":              true,
	"eth_maxPriorityFeePerGas":  true,
	"eth_feeHistory":            true,
	"eth_getBlockByNumber":      true,
	"eth_getTransactionCount":   true,
	"eth_sendRawTransaction":    true,
	"eth_getTransactionReceipt": true,
	"eth_getTransactionByHash":  true,
	"net_version":               true,
}

// maxBodyBytes: the largest envelope read — ethers' own batch ceiling
// (JsonRpcApiProvider batchMaxSize, 1 MiB) and the envelope around it, so
// nothing the SDK sends is refused for its size, and nothing larger is read.
const maxBodyBytes = 1<<20 + 1024

// maxBatch: ethers' own batchMaxCount (100): ethers splits a larger batch
// itself, so nothing the SDK sends is above it. Each request is charged,
// so a full batch spends 100 of the account's 600 an hour.
const maxBatch = 100

// reject emits a JSON-RPC-shaped error with the given HTTP status. ethers throws
// on any non-2xx status, so the status code is what matters to the caller.
func reject(status int, msg string) {
	b, _ := json.Marshal(msg)
	oh.SetHTTPResponse(status, map[string]string{"Content-Type": "application/json"},
		[]byte(`{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":`+string(b)+`}}`))
}

func main() {
	body, err := io.ReadAll(io.LimitReader(os.Stdin, maxBodyBytes+1))
	if err != nil || len(body) == 0 {
		reject(400, "missing request body")
		return
	}
	if len(body) > maxBodyBytes {
		reject(413, "request body too large")
		return
	}

	var env envelope
	if json.Unmarshal(body, &env) != nil || len(env.RPC) == 0 {
		reject(400, "invalid request envelope")
		return
	}

	host, ok := alchemyHost[env.Chain]
	if !ok {
		reject(400, "unsupported chain")
		return
	}
	userID, status, refusal, pass := oh.RawWalletCaller(env.Chain)
	if !pass {
		oh.SetHTTPResponse(status, map[string]string{"Content-Type": "application/json"}, []byte(refusal))
		return
	}
	// Every request of the body (ethers may batch) read by its exact keys, and
	// what goes upstream is the body re-serialised from what was checked: a differently-cased or duplicate `method` no longer
	// carries an unlisted method past the allowlist.
	// A batch above maxBatch is refused by its own name.
	checked := oh.CheckJSONRPCBody(env.RPC, maxBatch, oh.AllowedMethods(allowedMethods))
	if checked.Refusal != "" {
		status, refusal := oh.RawJSONRPCRefusal(checked.Refusal, maxBatch)
		oh.SetHTTPResponse(status, map[string]string{"Content-Type": "application/json"}, []byte(refusal))
		return
	}

	// A namespace without the key is told so before anything is charged.
	key, missing := oh.AlchemyAPIKey()
	if missing != "" {
		status, refusal := oh.RawMisconfigured(missing)
		oh.SetHTTPResponse(status, map[string]string{"Content-Type": "application/json"}, []byte(refusal))
		return
	}
	// Charged to the account's Alchemy budget, the one rpc-evm spends: one budget per upstream key, whichever door reaches it.
	// One unit per request the body carries: a batch of 100 is
	// 100 requests under our key, all charged or none.
	if status, refusal, pass := oh.RawRelayBudgetSpent(userID, oh.RelayAlchemy, checked.Requests); !pass {
		oh.SetHTTPResponse(status, map[string]string{"Content-Type": "application/json"}, []byte(refusal))
		return
	}

	resp := oh.HTTPFetch("POST", "https://"+host+".g.alchemy.com/v2/"+key,
		map[string]string{"Content-Type": "application/json"}, string(checked.Upstream))
	if resp.Status == 0 {
		reject(502, "upstream fetch failed")
		return
	}

	// Pass the upstream status + body through verbatim — ethers sees a real
	// JSON-RPC endpoint.
	oh.SetHTTPResponse(resp.Status, map[string]string{"Content-Type": "application/json"}, []byte(resp.Body))
}
