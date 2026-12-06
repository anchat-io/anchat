// group-index-prune — deletes entries of a group index.
//
// NO CALLER: public, called with no session (authRpcInvoke withoutSession). An
// entry leaves an index only this way: the index key, derived from the
// recovery words, signs the ids it removes with a minute and a counter, within
// a minute of the server's clock, taken once (the owner calls' replay table).
// So a session — a stolen phone's included — can add to an index but never
// hide a group from its owner. The rules and every refusal are
// oramahost.GlogIndexPrune (serverless/oramahost/glogindex.go).
//
// LOGGING: steps only. Never an index id or an entry id.
package main

import oh "anchat/serverless/oramahost"

func main() {
	// The request is read first, so the reply id is known before any answer.
	var req oh.GlogIndexPruneRequest
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	oh.GlogIndexPrune(req)
}
