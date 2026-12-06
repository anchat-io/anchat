// group-log-slot-put — Puts a member's slot in a private group's log, CAS on its put count, signed by its write token, answered with a slot receipt.
//
// ANONYMOUS BY DESIGN: public, called with no session (authRpcInvoke
// withoutSession). The rules, the order of the checks and every refusal are
// oramahost.GlogSlotPut (serverless/oramahost/glog*.go). This
// function names its VOPRF implementation in glogcrypto.go.
//
// LOGGING: steps only. Never a log id, a token, a key or a hash.
package main

import oh "anchat/serverless/oramahost"

func main() {
	// The request is read first, so the reply id is known before any answer.
	var req oh.GlogSlotPutRequest
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	oh.GlogSlotPut(glogCrypto, req)
}
