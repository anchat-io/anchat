// directory-evaluate — handler for `directory.evaluate`, the first half of a
// private lookup.
//
// A stranger is found by a username or a pair code without the name reaching
// the server and without the server learning who searched. The client blinds
// the name (one element per form the typed text has the shape of, at most two:
// "one query, one unit"), this function evaluates the elements under the
// DIRECTORY KEY — derived from USERNAME_PEPPER, introvoprf.DirectoryKey — with
// one DLEQ proof that it used the key the app pinned
// (the config overlay's keys/directoryKeys.json), and the client unblinds to y, from which it
// computes the tag (directory-find) and the record key. The blinded elements are
// uniform whatever the name (RFC 9497 §7.1): the server sees no name.
//
// ANONYMOUS BY DESIGN. `public: true`, called with no session: there is no
// caller to ask about, so the call is paid with a LOOKUP TOKEN — a VOPRF token
// the account was issued blind (`intro.issue`, purpose "lookup"), so its spending
// cannot be linked to the account. The token is verified (the lookup root with its
// month as the POPRF info, introvoprf.DeriveLookupRoot, a constant-time comparison
// of y) and spent here,
// once: its hash is recorded with the minute, and the same token then pays one
// find within LookupFindWindowMin. The record holds no token, no element, no
// name and no account.
//
// Refusals, by name: VALIDATION_FAILED (`lookup_token`, `blinded`,
// `blinded_element`), LOOKUP_TOKEN_INVALID (not a token of a redeemable month, or
// not the server's), LOOKUP_TOKEN_SPENT (already evaluated), and
// NAMESPACE_MISCONFIGURED (`intro_seed_missing` / `intro_seed_malformed`,
// `username_pepper_missing`; retryable). The work is done before the spend, so a
// request refused for its elements costs no token; an answer lost after the spend
// is a token lost, and the client draws another.
//
// LOGGING: steps only. Never a token, an element, a tag or an output.
package main

import (
	"encoding/base64"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	LookupToken *oh.LookupToken `json:"lookup_token"`
	Blinded     []string        `json:"blinded"`
}

// spendSQL records the token's evaluate, once: a second evaluate of the same
// token inserts nothing.
const spendSQL = `INSERT INTO lookup_spent (token_hash, key_epoch, evaluated_min, finds)
 VALUES (?, ?, ?, 0)
 ON CONFLICT(token_hash) DO NOTHING`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	epoch, nonce, y, ok := oh.ParseLookupToken(req.LookupToken)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "lookup_token", false, nil)
		return
	}
	if len(req.Blinded) < 1 || len(req.Blinded) > oh.LookupMaxForms {
		oh.AckReason("VALIDATION_FAILED", "blinded", false, nil)
		return
	}
	blinded := make([][]byte, len(req.Blinded))
	for i, b := range req.Blinded {
		raw, err := base64.StdEncoding.Strict().DecodeString(b)
		if err != nil || len(raw) != introvoprf.ElementBytes {
			oh.AckReason("VALIDATION_FAILED", "blinded_element", false, nil)
			return
		}
		blinded[i] = raw
	}
	nowMs := oh.NowMillis()
	input := introvoprf.LookupTokenInput(epoch, nonce)
	if !tokenGenuine(epoch, input, y, nowMs) {
		return
	}
	pepper, ok := oh.AckPepperOrFail("directory-evaluate")
	if !ok {
		return
	}
	key, err := introvoprf.DirectoryKey(pepper)
	if err != nil {
		oh.LogError("directory-evaluate: step:directory_key")
		oh.AckError("SERVER_ERROR", "the directory key could not be derived", false)
		return
	}
	evaluated, proof, err := key.BlindEvaluateBatch(blinded)
	if err == introvoprf.ErrInvalidElement {
		oh.AckReason("VALIDATION_FAILED", "blinded_element", false, nil)
		return
	}
	if err != nil {
		oh.LogError("directory-evaluate: step:evaluate")
		oh.AckError("SERVER_ERROR", "the elements could not be evaluated", false)
		return
	}
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(spendSQL, introvoprf.TokenHash(input), epoch, nowMs/60000),
	})
	if err != nil {
		oh.AckDBError("directory-evaluate: step:spend", err)
		return
	}
	if len(res.Results) != 1 {
		oh.LogError("directory-evaluate: step:spend malformed envelope")
		oh.AckError("STORAGE_ERROR", "the spend was not confirmed", true)
		return
	}
	if res.At(0).RowsAffected != 1 {
		oh.AckError("LOOKUP_TOKEN_SPENT", "the lookup token is spent", false)
		return
	}
	out := make([]string, len(evaluated))
	for i, e := range evaluated {
		out[i] = base64.StdEncoding.EncodeToString(e)
	}
	oh.AckOk(map[string]interface{}{"evaluated": out, "proof": base64.StdEncoding.EncodeToString(proof)})
}

// tokenGenuine: the token is of a redeemable month and its output is the
// server's own evaluation of its input under the lookup root with that month's
// info. On a refusal it has answered.
func tokenGenuine(epoch uint32, input, y []byte, nowMs int64) bool {
	if !oh.LookupRedeemableEpoch(epoch, nowMs) {
		oh.AckError("LOOKUP_TOKEN_INVALID", "the lookup token is not valid", false)
		return false
	}
	seed, reason := oh.IntroSeed()
	if reason != "" {
		oh.AckIntroSeedRefusal(reason)
		return false
	}
	key, err := introvoprf.DeriveLookupRoot(seed)
	if err != nil {
		oh.LogError("directory-evaluate: step:lookup_key")
		oh.AckError("SERVER_ERROR", "the lookup key could not be derived", false)
		return false
	}
	genuine, err := key.VerifyToken(input, introvoprf.LookupInfo(epoch), y)
	if err != nil {
		oh.LogError("directory-evaluate: step:verify")
		oh.AckError("SERVER_ERROR", "the lookup token could not be evaluated", false)
		return false
	}
	if !genuine {
		oh.AckError("LOOKUP_TOKEN_INVALID", "the lookup token is not valid", false)
		return false
	}
	return true
}
