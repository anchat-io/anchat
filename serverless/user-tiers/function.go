// user-tiers — batch-resolve the server-authoritative subscription tier
// ("FREE" | "PREMIUM" | "VIP") for a set of users.
//
// Why this exists: a device only ever holds its OWN
// subscription row (applySubscriptionCreated fires solely on the caller's
// user/{id}/account topic). It therefore cannot know any other user's PAID
// tier — not a stranger's, not even a friend's — and the client's local
// resolveTiersForUsers defaults everyone else to FREE. That let a FREE user
// send a message-request to a PREMIUM user (the list showed them FREE), which
// the server then correctly rejected with TIER_GATE, leaving a dead local
// chat. The server is the tier authority; this endpoint lets any list view
// (search, group add-member picker, friends, profile) fetch the real tier so
// the badge is correct and the client's optimistic gate matches the server.
//
// Read-only, JWT-gated, and RELATION-gated: a tier
// links an account to what its owner holds, so it is answered only for the
// caller itself and the ids it is related to (oh.RelatedUsers: a co-participant
// of a group; a contact's tier is read on its door). The ids
// outside that relation are left out of `tiers` and counted in `dropped`: an id
// that is absent is UNKNOWN, never FREE. Routed as op "user.tiers" by the
// rpc-router's generic dot→dash mapping; no router change needed.
package main

import oh "anchat/serverless/oramahost"

type request struct {
	UserIDs []string `json:"user_ids"`
}

// maxUserIDs caps the batch so a caller can't force an unbounded IN(...) query.
// Mirrors the list sizes the client actually sends (a friends list / search
// page); larger requests are truncated rather than rejected so the common
// path never fails on an off-by-a-few overage.
const maxUserIDs = 200

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	if len(req.UserIDs) == 0 {
		oh.AckOk(map[string]interface{}{"tiers": map[string]string{}, "dropped": 0})
		return
	}
	if len(req.UserIDs) > maxUserIDs {
		req.UserIDs = req.UserIDs[:maxUserIDs]
	}
	related, dropped, ok := oh.RelatedUsers(caller, req.UserIDs)
	if !ok {
		oh.AckRelationUnreadable()
		return
	}
	// Read strictly: a failed read answered every account
	// FREE, and the client drew a paying contact as Free and gated on it. An
	// account with no row is left out, unconfirmed (oh.ResolveTiersStrict).
	tiers, err := oh.ResolveTiersStrict(related)
	if err != nil {
		oh.AckDBError("user-tiers: step:tiers_read", err)
		return
	}
	oh.AckOk(map[string]interface{}{"tiers": tiers, "dropped": dropped})
}
