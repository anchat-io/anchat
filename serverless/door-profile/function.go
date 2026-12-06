// door-profile — handler for the `door.profile` op.
//
// A contact reads the profile of the account behind a door it holds — the two
// profile ciphertexts as `profile.fetch` serves them (it opens the one it holds
// a key for) — with the account's tier and its `username_tag`, against which
// the contact checks a handle by evaluating the name privately (the
// server never receives the name). On an INTRO door it answers the tier alone:
// a stranger about to send a request learns whether its tier may send one, and nothing of the profile until the request is accepted.
//
// The door is the whole relation (door-keys says why). Public, reachable only
// through the router. THE ORDER, each refusal by name: the door
// (oh.DoorGate: DOOR_OP_NEEDS_CAP_SOCKET, DOOR_CLOSED, ACCOUNT_VANISHED with
// the statement); an intro door's token (INTRO_TOKEN_REQUIRED, _INVALID,
// _SPENT; bound to the door with no use counted), a contact door's none
// (INTRO_TOKEN_UNEXPECTED); the door's budget, 60 an hour (RATE_LIMITED
// `door_profile_budget`).
//
// A contact door also carries `tier_cert`: the tier signed for 7 days under the
// namespace's tier key (oh.IssueTierCert), the proof a private group's
// chain rules ask of a promotion's or a transfer's target. An intro door never does.
//
// `profile.status` is `ok` (epoch, version, both blobs) or `not_published`:
// two facts, as profile.fetch names them. `username_tag` is null for an
// account with no name.
//
// LOGGING: a failure the function and the step. No door, account or token.
package main

import (
	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	IntroToken *oh.IntroTokenWire `json:"intro_token"`
	Cap        *oh.DoorGrant      `json:"__cap"`
}

const (
	profileSQL = `SELECT epoch, version, full_blob, card_blob FROM profiles WHERE user_id = ?`
	tagSQL     = `SELECT username_tag FROM users WHERE user_id = ?`
)

// evaluateIntro: introvoprf's evaluation under the intro root with the token's
// epoch as the POPRF info, through a variable so a test drives the gate without
// the curve.
var evaluateIntro = func(seed []byte, epoch uint32, input []byte) ([]byte, error) {
	k, err := introvoprf.DeriveIntroRoot(seed)
	if err != nil {
		return nil, err
	}
	return k.Evaluate(input, introvoprf.IntroInfo(epoch))
}

func codec() oh.IntroCodec {
	return oh.IntroCodec{Input: introvoprf.TokenInput, Hash: introvoprf.TokenHash, Evaluate: evaluateIntro,
		NonceBytes: introvoprf.NonceBytes, OutputBytes: introvoprf.OutputBytes}
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	nowMs := oh.NowMillis()
	doorID, door, ok := oh.DoorGate(req.Cap, nowMs/60000, nil, "door-profile")
	if !ok {
		return
	}
	intro := door.Kind == oh.DoorKindIntro
	if intro {
		tok, ok := oh.IntroTokenOpensRead(req.IntroToken, doorID, codec(), nowMs, "door-profile")
		if !ok {
			return
		}
		// What the token has read, before the door's budget: one token cannot spend every stranger's profile reads.
		if !oh.AckIntroTokenProfileReadSpent(tok.Hash, "door-profile") {
			return
		}
	} else if oh.AckIfIntroTokenOnContactDoor(req.IntroToken) {
		return
	}
	if !oh.AckDoorReadBudgetSpent(oh.DoorProfileBudgetKey(doorID), oh.ReasonDoorProfileBudget,
		oh.DoorProfilesPerHour, "door-profile") {
		return
	}
	// The tier is read strictly: a read that failed is said,
	// retryable — never FREE for a paying account.
	tier, ok := oh.ResolveTierStrict(door.UserID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "the account's tier could not be read", true)
		return
	}
	if intro {
		oh.AckOk(map[string]interface{}{"tier": tier})
		return
	}
	var profiles []struct {
		Epoch    int64  `json:"epoch"`
		Version  int64  `json:"version"`
		FullBlob string `json:"full_blob"`
		CardBlob string `json:"card_blob"`
	}
	var tags []struct {
		UsernameTag *string `json:"username_tag"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{oh.Query(profileSQL, door.UserID), oh.Query(tagSQL, door.UserID)},
		[]interface{}{&profiles, &tags}); err != nil {
		oh.AckDBError("door-profile: step:profile", err)
		return
	}
	profile := map[string]interface{}{"user_id": door.UserID, "status": "not_published"}
	if len(profiles) == 1 {
		p := profiles[0]
		profile = map[string]interface{}{"user_id": door.UserID, "status": "ok", "epoch": p.Epoch,
			"version": p.Version, "full_blob": p.FullBlob, "card_blob": p.CardBlob}
		// A signer not active at the head — revoked since, or listed and lapsed: what the reader judges it by.
		evidence, ok := oh.ProfileSignerEvidence(map[string]string{door.UserID: p.FullBlob})
		if !ok {
			oh.AckError("STORAGE_ERROR", "the profile's signer could not be read", true)
			return
		}
		if ev, has := evidence[door.UserID]; has {
			profile["signer_evidence"] = ev
		}
	}
	var tag interface{}
	if len(tags) == 1 && tags[0].UsernameTag != nil && *tags[0].UsernameTag != "" {
		tag = *tags[0].UsernameTag
	}
	// The account's tier as a signed certificate, beside the plain `tier`: a promotion, an
	// owner transfer or an invite into a private group needs the TARGET's certificate, and
	// a contact or co-member reaches the target's profile on this door already. The server
	// learns nothing new (it states the tier above). A seed not set is said, never a
	// profile without the proof the receiver is owed.
	seed, reason := oh.TierCertSeedOf(oh.GetSecret("TIER_CERT_SEED"))
	if reason != "" {
		oh.AckReason("NAMESPACE_MISCONFIGURED", reason, true, nil)
		return
	}
	cert, _ := oh.IssueTierCert(seed, door.UserID, tier, nowMs)
	oh.AckOk(map[string]interface{}{"profile": profile, "tier": tier, "username_tag": tag, "tier_cert": cert})
}
