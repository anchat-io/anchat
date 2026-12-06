// group-log-box-get — Reads up to 64 boxes of a private group's log by id, paid with a read token.
//
// ANONYMOUS BY DESIGN: public, called with no session (authRpcInvoke
// withoutSession). The rules, the order of the checks and every refusal are
// oramahost.GlogBoxGet (serverless/oramahost/glog*.go). This
// function names its VOPRF implementation in glogcrypto.go.
//
// LOGGING: steps only. Never a log id, a token, a key or a hash.
package main

import oh "anchat/serverless/oramahost"

func main() {
	// The request is read first, so the reply id is known before any answer.
	var req oh.GlogBoxGetRequest
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	oh.GlogBoxGet(glogCrypto, req)
}
