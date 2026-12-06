// group-log-box-put — Puts door and rejoin boxes in a private group's log, unlabelled, signed by a write token of the set.
//
// ANONYMOUS BY DESIGN: public, called with no session (authRpcInvoke
// withoutSession). The rules, the order of the checks and every refusal are
// oramahost.GlogBoxPut (serverless/oramahost/glog*.go). This
// function names its VOPRF implementation in glogcrypto.go.
//
// LOGGING: steps only. Never a log id, a token, a key or a hash.
package main

import oh "anchat/serverless/oramahost"

func main() {
	// The request is read first, so the reply id is known before any answer.
	var req oh.GlogBoxPutRequest
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	oh.GlogBoxPut(glogCrypto, req)
}
