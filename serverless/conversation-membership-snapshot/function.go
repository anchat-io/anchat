// conversation-membership-snapshot — handler for `conversation.membership-snapshot`.
// READ side.
//
// Returns the caller's FULL active-membership set: every conversation_id where
// the caller has a participant row with left_at IS NULL — the canonical
// IsParticipant predicate (oramahost.IsParticipant), in bulk.
//
// Distinct from conversation.sync-summary ON PURPOSE: sync-summary additionally
// filters ACCEPTED-only + non-deleted AND drops empty conversations (its job is
// the badge/latest-message reconcile). Using THAT set to reconcile membership
// would wrongly evict legitimate local rows — pending invites (acceptance
// PENDING) and rooms with no own server row (the client keeps rooms via their
// parent group). So this returns the RAW membership predicate, unfiltered, and
// the client reconciles its local conversation_participants against it: any
// local active row NOT covered here (top-level directly, or a room via its
// parent group) is stale and gets marked left locally.
//
// Read at consistency "none" — local-follower (~1ms), the standard for read
// gathers here. Safe EVEN THOUGH this read drives client-side membership
// evictions: the orama gateway's BatchQueryConsistency reads the local raft
// /status and AUTO-DEGRADES a "none" read to a leader-routed read whenever the
// follower is behind on apply. So a stale follower can never omit a conversation
// the caller just joined (which would cause a false eviction) — "none" is thus
// strictly stronger than a naive follower read: fast when caught up,
// leader-correct when stale, and it keeps the read distributed. Same rationale
// (and the platform's auto-degrade) as sync-deltas, which is itself
// delivery-critical and also reads "none".
package main

import oh "anchat/serverless/oramahost"

func main() {
	// Input-less, so ReadStdin never runs: capture the router's __reply_id
	// first, or an async dispatch's answer goes to stdout and is lost.
	oh.CaptureAsyncReply()
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}

	var rows []struct {
		ConversationID string `json:"conversation_id"`
	}
	if err := oh.DBQueryBatchIntoConsistency(
		[]oh.DBOp{oh.Query(
			`SELECT conversation_id
			 FROM conversation_participants
			 WHERE user_id = ? AND left_at IS NULL`,
			caller)},
		[]interface{}{&rows},
		"none",
	); err != nil {
		oh.AckDBError("membership snapshot read failed", err)
		return
	}

	ids := make([]string, 0, len(rows))
	for _, r := range rows {
		if r.ConversationID != "" {
			ids = append(ids, r.ConversationID)
		}
	}
	oh.AckOk(map[string]interface{}{"conversation_ids": ids})
}
