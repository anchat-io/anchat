// group-index-get — a page of a group index.
//
// NO CALLER: public, called with no session (authRpcInvoke withoutSession). It
// believes the signature of the index key, derived from the recovery words,
// over (index id, page, minute, counter), within a minute of the server's
// clock, taken once (the owner calls' replay table). The rules and every
// refusal are oramahost.GlogIndexGet (serverless/oramahost/glogindex.go).
//
// LOGGING: steps only. Never an index id or an entry.
package main

import oh "anchat/serverless/oramahost"

func main() {
	// The request is read first, so the reply id is known before any answer.
	var req oh.GlogIndexGetRequest
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	oh.GlogIndexGet(req)
}
