// auth-claims-provider — RESERVED gateway hook.
//
// Invoked BY THE GATEWAY at /v1/auth/verify, AFTER wallet-signature
// validation and BEFORE JWT mint. This is NOT a client RPC.
//
// Input (stdin):  {"wallet": "<authenticated subject>", "namespace": "<ns>"}
// Output (stdout): a BARE JSON object of string→string ADDITIVE claims that
// the gateway merges into JWTClaims.Custom and signs:
//
//	{"account_id": "<users.user_id>"}
//
// or {} when the wallet has no linked user yet (mid-onboarding). The gateway
// is fail-open per the contract: zero claims degrade push registration to
// wallet-keyed (today's behavior), never break auth — so this function must
// NEVER emit an error envelope, only a claims object.
//
// account_id carries users.user_id — the recipient identity that PushSendV2
// queries on. The gateway read-side (resolveCallerUserID, shipped per
// comment #891 + renamed to account_id per #920) prefers this claim over the
// wallet sub for push_devices keying, collapsing N linked wallets on one
// device to one identity row and killing the wallet×device duplicate-push
// fan-out.
//
// Wire note: the gateway parses this function's raw stdout as the claims
// object, so we deliberately do NOT use oh.AckOk's {ok,result} envelope.
// (If the hook ships expecting the Ack envelope instead, only main()'s
// three Stdout writes change — flagged for confirmation with the platform.)
//
// Direct invocation by a namespace API-key holder only reveals the
// wallet→user_id mapping, which is already exposed by user.search and the
// conversation layer — no privileged data.
package main

import (
	"encoding/json"
	"os"

	oh "anchat/serverless/oramahost"
)

type request struct {
	Wallet    string `json:"wallet"`
	Namespace string `json:"namespace"`
}

func emit(claims map[string]string) {
	out, err := json.Marshal(claims)
	if err != nil {
		out = []byte(`{}`)
	}
	os.Stdout.Write(out)
}

func main() {
	var req request
	if !oh.ReadStdin(&req) || req.Wallet == "" {
		// Malformed invocation — zero claims, mint proceeds (fail-open).
		emit(map[string]string{})
		return
	}

	// The account is the one whose SOLANA address signed in, matched exactly
	// (oh.IdentityUserQuery): an EVM or Bitcoin receive address
	// proves nothing about who holds it, and the account_id signed into the
	// JWT is the identity every function trusts.
	// consistency:weak (leader) - NOT none, by the platform's read semantics
	// (see the read below).
	var rows []struct {
		UserID string `json:"user_id"`
	}
	err := oh.DBQueryBatchIntoConsistency(
		[]oh.DBOp{oh.IdentityUserQuery(req.Wallet)},
		[]interface{}{&rows},
		"", // weak/leader read: a none-read on a minutes-stale follower would mint ANOTHER claim-less JWT and defeat the re-mint
	)
	if err != nil {
		// Fail-open toward the GATEWAY (zero claims, mint proceeds) but
		// never invisible toward the operator: a wallets read failure here
		// silently degrades every login to wallet-keyed push otherwise.
		oh.LogError("auth-claims-provider: wallets read failed: " + err.Error())
		emit(map[string]string{})
		return
	}
	if len(rows) == 0 || rows[0].UserID == "" {
		// Wallet authenticated at the gateway but user-create not yet
		// committed (or follower lag under consistency:none) — zero
		// claims; the next login/refresh after the row lands carries it.
		emit(map[string]string{})
		return
	}

	emit(map[string]string{"account_id": rows[0].UserID})
}
