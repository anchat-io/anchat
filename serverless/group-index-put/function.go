// group-index-put — handler for `group.index-put`.
//
// Session-bound, a finished account, NOT open to a pending device (a stolen
// phone's pending session must not fill the index). One opaque entry,
// sealed on the phone to the index key from the recovery words; the server
// keeps it under the index id and learns how many groups the account has. The
// first put pins the index to the account, proving it holds the index key. The
// rules and every refusal are oramahost.GlogIndexPut
// (serverless/oramahost/glogindex.go).
//
// LOGGING: steps only. Never an index id, an account or an entry.
package main

import oh "anchat/serverless/oramahost"

func main() {
	var req oh.GlogIndexPutRequest
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	oh.GlogIndexPut(caller, req)
}
