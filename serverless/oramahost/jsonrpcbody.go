package oramahost

import (
	"encoding/json"
	"strconv"
)

// THE JSON-RPC BODY OUR PROXIES RELAY.
//
// Every wallet proxy relays a client's JSON-RPC request under one of our paid
// keys (Helius, Alchemy) and allows only the methods it names. Reading the
// method through a struct field was the hole: Go's encoding/json matches keys
// case-insensitively and the last one wins, so
// `{"method":"getProgramAccounts","Method":"getBalance"}` was judged getBalance
// while the upstream, which reads the exact key `method`, ran
// getProgramAccounts — and the ORIGINAL bytes were what went upstream.
//
// CheckedJSONRPC is the one reading of such a body, rpc-solana-http's rule
// made shared: a request object holds exactly the JSON-RPC 2.0 members by
// their exact names (`jsonrpc`, `id`, `method`, `params`), its method is a
// string the caller's check accepts, and what goes upstream is the body
// RE-SERIALISED from what was checked, so a duplicate key cannot carry one
// method past the check and another to the node.

// jsonRPCMembers are the members a JSON-RPC 2.0 request object may hold, by
// their exact names.
var jsonRPCMembers = map[string]bool{"jsonrpc": true, "id": true, "method": true, "params": true}

// JSONRPCCheck judges one request: its method (exact, case-sensitive) and its
// params as sent ("" when absent). It answers the params to send upstream
// (nil to send the request's own, re-serialised) and whether it may go.
type JSONRPCCheck func(method string, params json.RawMessage) (json.RawMessage, bool)

// The reasons a JSON-RPC body is refused, each its own fact.
const (
	// ReasonJSONRPCBatchTooLarge: a batch of more requests than the proxy
	// relays in one body (its maxBatch), with `max_batch`.
	ReasonJSONRPCBatchTooLarge = "jsonrpc_batch_too_large"
	// ReasonJSONRPCRefused: not JSON, an empty batch, a batch where none is
	// allowed, an object with any member but the JSON-RPC ones (`Method`
	// included), a method that is not a string, or one the check refuses.
	ReasonJSONRPCRefused = "jsonrpc_request_refused"
)

// JSONRPCBody is a checked JSON-RPC body: what goes upstream, how many
// requests it carries (1 for a single object, a batch's length — what the relay
// budget charges), and, when it is refused, why (Refusal != "").
type JSONRPCBody struct {
	Upstream []byte
	Requests int
	Refusal  string
}

// CheckJSONRPCBody parses `body` as one request object, or — when maxBatch > 0
// — a batch of 1..maxBatch of them, holds each to the member rule and to
// `check`, and answers the body to send upstream with its request count. A batch
// above maxBatch is refused by its own reason (ReasonJSONRPCBatchTooLarge),
// before any element is read; every other refusal of the whole body is
// ReasonJSONRPCRefused.
func CheckJSONRPCBody(body []byte, maxBatch int, check JSONRPCCheck) JSONRPCBody {
	var batch []map[string]json.RawMessage
	if json.Unmarshal(body, &batch) == nil {
		if maxBatch <= 0 || len(batch) == 0 {
			return JSONRPCBody{Refusal: ReasonJSONRPCRefused}
		}
		if len(batch) > maxBatch {
			return JSONRPCBody{Refusal: ReasonJSONRPCBatchTooLarge}
		}
		for _, obj := range batch {
			if !checkJSONRPCRequest(obj, check) {
				return JSONRPCBody{Refusal: ReasonJSONRPCRefused}
			}
		}
		out, err := json.Marshal(batch)
		if err != nil {
			return JSONRPCBody{Refusal: ReasonJSONRPCRefused}
		}
		return JSONRPCBody{Upstream: out, Requests: len(batch)}
	}
	var single map[string]json.RawMessage
	if json.Unmarshal(body, &single) != nil || !checkJSONRPCRequest(single, check) {
		return JSONRPCBody{Refusal: ReasonJSONRPCRefused}
	}
	out, err := json.Marshal(single)
	if err != nil {
		return JSONRPCBody{Refusal: ReasonJSONRPCRefused}
	}
	return JSONRPCBody{Upstream: out, Requests: 1}
}

// CheckedJSONRPC is CheckJSONRPCBody for a caller that needs neither the
// request count nor the reason (rpc-solana, rpc-evm, nft-verify: one request
// object, no batch, maxBatch 0): the body to send upstream, ok=false for any
// refusal. A proxy that relays batches charges by the count and names the
// refusal, so it reads CheckJSONRPCBody.
func CheckedJSONRPC(body []byte, maxBatch int, check JSONRPCCheck) ([]byte, bool) {
	r := CheckJSONRPCBody(body, maxBatch, check)
	return r.Upstream, r.Refusal == ""
}

// RawJSONRPCRefusal is a raw-HTTP proxy's answer to a refused body: 400
// VALIDATION_FAILED jsonrpc_batch_too_large with `max_batch`, or 403
// jsonrpc_request_refused (a method not allowed, a malformed request).
func RawJSONRPCRefusal(refusal string, maxBatch int) (status int, body string) {
	if refusal == ReasonJSONRPCBatchTooLarge {
		return 400, `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"batch too large",` +
			`"data":{"code":"VALIDATION_FAILED","reason":"` + ReasonJSONRPCBatchTooLarge +
			`","max_batch":` + strconv.Itoa(maxBatch) + `}}}`
	}
	return 403, `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"method not allowed",` +
		`"data":{"code":"VALIDATION_FAILED","reason":"` + ReasonJSONRPCRefused + `"}}}`
}

// checkJSONRPCRequest holds one request object to the member rule and to
// `check`, writing back the params `check` answers.
func checkJSONRPCRequest(obj map[string]json.RawMessage, check JSONRPCCheck) bool {
	if obj == nil {
		return false
	}
	for k := range obj {
		if !jsonRPCMembers[k] {
			return false
		}
	}
	raw, ok := obj["method"]
	if !ok {
		return false
	}
	var method string
	if json.Unmarshal(raw, &method) != nil {
		return false
	}
	params, ok := check(method, obj["params"])
	if !ok {
		return false
	}
	if params != nil {
		obj["params"] = params
	}
	return true
}

// AllowedMethods is a JSONRPCCheck that accepts exactly the methods in
// `allowed`, params as sent.
func AllowedMethods(allowed map[string]bool) JSONRPCCheck {
	return func(method string, _ json.RawMessage) (json.RawMessage, bool) {
		return nil, allowed[method]
	}
}
