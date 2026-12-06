// nft-verify — raw-HTTP Helius proxy: the signed-in wallet's OWN NFTs, before
// its account is finished (the avatar picker at signup).
//
// Why this exists: the signup's avatar step runs before the
// account is finished (src/features/auth/components/AvatarForm.tsx), so it
// cannot use rpc-solana / rpc-solana-http, which serve a finished account only
// (Settings' picker reads the wallet's list through them). It is reached
// directly (serverless/direct-invocable.json) with the session's JWT, sent by
// gatewayFetch (src/services/ownNftsBeforeAccount.ts). The paid Helius key
// lives in a namespace secret and never ships in the client bundle.
//
// It decides nothing: which NFT grants a tier is nft-reconcile's alone, from
// the namespace's secret. No collection is named here.
//
// WHAT IT RELAYS, and nothing else, under the key
// payment settlement and the NFT tier reconcile verify with:
//
//   - a signed-in caller: the session's JWT subject, the wallet that signed in.
//     No account is asked for: onboarding has none yet;
//   - each request charged to that wallet, and then to the finished account's
//     Helius budget or, for a wallet with no finished account, to the pool all
//     of them share (oh.RawNFTVerifySpent);
//   - a body of at most maxBodyBytes, one request object, never a batch;
//   - exactly the JSON-RPC members by their exact names, the method
//     `getAssetsByOwner`, and params that ask one thing: the assets of the
//     CALLER'S OWN wallet, one page, without fungibles (exactly `ownerAddress`,
//     `page`, `limit`, `displayOptions` = exactly `showFungible: false` and
//     `showCollectionMetadata`). So it is no relay of Helius for anyone's
//     wallet, or of any other DAS query;
//   - what goes upstream is the request RE-SERIALISED from what was checked
//     (oh.CheckedJSONRPC): a duplicate or differently-cased key cannot carry
//     one thing past the check and another to the node.
//
// Declares `raw_http_response: true` and passes the upstream Helius body
// through verbatim so the client reads it as the wallet's own
// read does (`{ result: { items: [...] } }`).
package main

import (
	"encoding/json"
	"io"
	"os"

	oh "anchat/serverless/oramahost"
)

// maxBodyBytes: the largest request relayed. The picker's is ~200 bytes.
const maxBodyBytes = 4 * 1024

// maxPageLimit: Helius DAS's own largest page; the client asks 1000.
const maxPageLimit = 1000

var jsonHeaders = map[string]string{"Content-Type": "application/json"}

func reject(status int, msg string) {
	b, err := json.Marshal(msg)
	if err != nil {
		oh.LogError("nft-verify: refusal not encoded: " + err.Error())
		oh.SetHTTPResponse(500, jsonHeaders, nil)
		return
	}
	oh.SetHTTPResponse(status, jsonHeaders,
		[]byte(`{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":`+string(b)+`}}`))
}

// ownerParams is the read's params, read by exact key (ownerCheck refuses any
// other member first).
type ownerParams struct {
	OwnerAddress   string         `json:"ownerAddress"`
	Page           int            `json:"page"`
	Limit          int            `json:"limit"`
	DisplayOptions displayOptions `json:"displayOptions"`
}

type displayOptions struct {
	ShowFungible           bool `json:"showFungible"`
	ShowCollectionMetadata bool `json:"showCollectionMetadata"`
}

var paramMembers = map[string]bool{"ownerAddress": true, "page": true, "limit": true, "displayOptions": true}
var displayMembers = map[string]bool{"showFungible": true, "showCollectionMetadata": true}

// exactMembers: raw is an object holding exactly the names in want, each once.
func exactMembers(raw json.RawMessage, want map[string]bool) bool {
	var members map[string]json.RawMessage
	if json.Unmarshal(raw, &members) != nil || len(members) != len(want) {
		return false
	}
	for k := range members {
		if !want[k] {
			return false
		}
	}
	return true
}

// ownerCheck accepts `getAssetsByOwner` over the caller's own wallet, one page,
// no fungibles, and answers the params re-serialised from what it read.
func ownerCheck(wallet string) oh.JSONRPCCheck {
	return func(method string, raw json.RawMessage) (json.RawMessage, bool) {
		if method != "getAssetsByOwner" || !exactMembers(raw, paramMembers) {
			return nil, false
		}
		var members map[string]json.RawMessage
		if json.Unmarshal(raw, &members) != nil || !exactMembers(members["displayOptions"], displayMembers) {
			return nil, false
		}
		var p ownerParams
		if json.Unmarshal(raw, &p) != nil {
			return nil, false
		}
		if p.OwnerAddress != wallet || p.Page < 1 || p.Limit < 1 || p.Limit > maxPageLimit ||
			p.DisplayOptions.ShowFungible {
			return nil, false
		}
		out, err := json.Marshal(p)
		if err != nil {
			return nil, false
		}
		return out, true
	}
}

func main() {
	// The signed-in wallet. Never the namespace key's identity: the JWT
	// subject alone.
	wallet := oh.GetCallerJwtSubject()
	if wallet == "" {
		oh.SetHTTPResponse(401, jsonHeaders,
			[]byte(`{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"missing or invalid auth","data":{"code":"AUTH_REQUIRED"}}}`))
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
	upstream, ok := oh.CheckedJSONRPC(body, 0, ownerCheck(wallet))
	if !ok {
		reject(403, "method not allowed")
		return
	}

	// Whose scan it is decides the second budget: a finished
	// account's own Helius budget, or the pool every wallet with no finished
	// account shares. A read that failed is said, never guessed either way.
	account, outcome := oh.ResolveFinishedCaller()
	if outcome == oh.CallerReadFailed {
		oh.SetHTTPResponse(503, jsonHeaders,
			[]byte(`{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"caller lookup failed","data":{"code":"STORAGE_ERROR"}}}`))
		return
	}
	key, missing := oh.HeliusAPIKey()
	if missing != "" {
		status, refusal := oh.RawMisconfigured(missing)
		oh.SetHTTPResponse(status, jsonHeaders, []byte(refusal))
		return
	}
	if status, refusal, pass := oh.RawNFTVerifySpent(wallet, account); !pass {
		oh.SetHTTPResponse(status, jsonHeaders, []byte(refusal))
		return
	}

	resp := oh.HTTPFetch("POST", "https://mainnet.helius-rpc.com/?api-key="+key, jsonHeaders, string(upstream))
	if resp.Status == 0 {
		reject(502, "upstream fetch failed")
		return
	}

	oh.SetHTTPResponse(resp.Status, jsonHeaders, []byte(resp.Body))
}
