// group-log-create — Creates a private group's log: entry 0 and the first set, signed by the genesis owner and admin keys, paid with write tokens.
//
// ANONYMOUS BY DESIGN: public, called with no session (authRpcInvoke
// withoutSession). The rules, the order of the checks and every refusal are
// oramahost.GlogCreate (serverless/oramahost/glog*.go). This
// function names its VOPRF implementation in glogcrypto.go.
//
// LOGGING: steps only. Never a log id, a token, a key or a hash.
package main

import oh "anchat/serverless/oramahost"

func main() {
	// The request is read first, so the reply id is known before any answer.
	var req oh.GlogCreateRequest
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	oh.GlogCreate(glogCrypto, req)
}
