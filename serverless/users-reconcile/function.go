// users-reconcile — handler for `users.reconcile`. READ side of the vanish
// "no trace" DURABLE path.
//
// The fast path (account-vanish owes account.purged to each peer's feed, in
// its own commit) reaches every peer that is online within the 7-day
// events-log retention. A
// peer offline LONGER than that misses the event entirely — the events log is
// pruned, so no replay can deliver it.
//
// This closes that gap WITHOUT a fallback: `users.deleted_at` is a DURABLE
// column (set by account-vanish, never pruned). On boot the client sends the
// user_ids it knows locally; this returns the subset the server has tombstoned.
// The client then replays the SAME `purgeUserLocally` for each, erasing every
// trace. Fast event + durable reconcile = eventually consistent, zero trace.
package main

import (
	"strings"

	oh "anchat/serverless/oramahost"
)

type request struct {
	UserIDs []string `json:"user_ids"`
}

// SQLite bound-parameter ceiling is ~999; the client chunks its known set into
// batches below this so a single reconcile query never overflows.
const maxUserIDs = 900

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	// Relation-gated: the vanish of an account is
	// told only to an account related to it (oh.RelatedUsers — a group
	// co-participant, DEPARTED OR VANISHED included; a contact learns a vanish on
	// its door). Any other id is dropped and counted, never answered
	// as "not purged". The vanish keeps a participant's rows, which is what
	// keeps a peer who was offline through it able to learn it.
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	if len(req.UserIDs) == 0 {
		oh.AckOk(map[string]interface{}{"purged": []string{}, "dropped": 0})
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
	if len(related) == 0 {
		oh.AckOk(map[string]interface{}{"purged": []string{}, "dropped": dropped})
		return
	}

	placeholders := make([]string, 0, len(related))
	args := make([]interface{}, 0, len(related))
	for _, id := range related {
		placeholders = append(placeholders, "?")
		args = append(args, id)
	}
	in := strings.Join(placeholders, ",")

	// consistency:"none" (local follower) is fine: a lagging follower that hasn't
	// yet applied a tombstone just returns the user as not-purged this boot; the
	// reconcile re-runs on the next boot and self-heals. No correctness risk — it
	// can only DELAY a purge, never wrongly purge a live user.
	// ONLY `deleted_at IS NOT NULL` — the one reliable "vanished" signal (set by
	// account-vanish). NEVER `is_active = 0`: that is ALSO the state of a
	// partially-onboarded user AND the default for a bundle-created profile row
	// (upsertProfileFromSync inserts is_active=0 and its ON CONFLICT never raises
	// it), so keying on it would report legitimate group members as "purged" and
	// the client would erase their messages + memberships (badge/unread loss).
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if !oh.DBQueryInto(
		`SELECT user_id FROM users
		 WHERE user_id IN (`+in+`)
		   AND deleted_at IS NOT NULL`,
		args, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "vanish lookup failed", true)
		return
	}

	purged := make([]string, 0, len(rows))
	for _, r := range rows {
		if r.UserID != "" {
			purged = append(purged, r.UserID)
		}
	}
	oh.AckOk(map[string]interface{}{"purged": purged, "dropped": dropped})
}
