// device-join-list — handler for `device.join-list`.
//
// The account's open join requests — pending and inside their window — with
// every stored field, for the device that will approve or deny one; and, apart
// (`answered`), the ids and outcomes of the requests that ended within the last
// day, so an approver that missed the answer's event settles its row to what
// the request became, not to "expired". The
// approver re-verifies each itself (the credential under I_acct, the request
// signature under the credential's I_dev) before it shows anything: this
// list is a transport, never a verdict.
//
// Only a device of the account reaches it: a device that is itself waiting,
// or denied, is refused by the router (oh.OpOpenToPendingDevice does not list
// this op), so a seed holder's pending session cannot watch the owner's
// requests.
package main

import (
	"time"

	oh "anchat/serverless/oramahost"
)

func main() {
	var req struct{}
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}

	now := oh.NowMillis()
	var rows []oh.JoinRequest
	var ended []struct {
		DeviceID string `json:"device_id"`
		Status   string `json:"status"`
	}
	var quota []struct {
		N      int64  `json:"n"`
		Oldest *int64 `json:"oldest"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		oh.Query(
			`SELECT device_id, credential, request_sig, platform, display_name, commit_value,
			        nonce_a, nonce_d, status, created_at, expires_at_ms, answered_at
			   FROM device_join_requests
			  WHERE user_id = ? AND status = 'pending' AND expires_at_ms > ?
			  ORDER BY expires_at_ms ASC`,
			caller, now,
		),
		oh.Query(joinListAnsweredSQL, caller, now, now-JoinListAnsweredMs, joinListCutoffIso(now)),
		oh.Query(
			`SELECT COUNT(*) AS n, MIN(requested_at_ms) AS oldest FROM device_join_request_log
			  WHERE user_id = ? AND requested_at_ms > ?`,
			caller, now-dayMs,
		),
	}, []interface{}{&rows, &ended, &quota}); err != nil {
		oh.AckDBError("device.join-list: lookup failed", err)
		return
	}

	requests := make([]map[string]interface{}, 0, len(rows))
	for _, r := range rows {
		requests = append(requests, map[string]interface{}{
			"device_id":     r.DeviceID,
			"credential":    r.Credential,
			"request_sig":   r.RequestSig,
			"platform":      r.Platform,
			"display_name":  r.DisplayName,
			"commit":        r.Commit,
			"nonce_a":       r.NonceA,
			"nonce_d":       r.NonceD,
			"status":        r.Status,
			"created_at":    r.CreatedAt,
			"expires_at_ms": r.ExpiresAtMs,
		})
	}
	answered := make([]map[string]interface{}, 0, len(ended))
	for _, e := range ended {
		answered = append(answered, map[string]interface{}{"device_id": e.DeviceID, "status": e.Status})
	}
	if len(quota) != 1 {
		oh.AckError("SERVER_ERROR", "device.join-list: the quota count answered no row", true)
		return
	}
	oh.AckOk(map[string]interface{}{
		"requests":  requests,
		"answered":  answered,
		"admission": joinAdmission(quota[0].N, quota[0].Oldest, len(rows) > 0),
	})
}

// maxRequestsPerDay and dayMs are device-join-request's own: the quota that
// function refuses `join_quota` on, counted over the same log with the same predicate.
// Each function is its own module, so the two are held equal by
// tests/specs/device-join-admission.test.ts, not by a shared import (which would change
// every function's build).
const maxRequestsPerDay = 3

const dayMs = 24 * 60 * 60 * 1000

// joinAdmission: whether a join request made now could be stored. The
// existing device asks before it hands the phrase over, so a phone that cannot join never
// receives it. `others_open`: an open request already holds the account (`join_pending`);
// `next_slot_at_ms`: when the oldest counted request leaves the day, once the limit is
// reached (for the text), else null.
func joinAdmission(requestsToday int64, oldest *int64, othersOpen bool) map[string]interface{} {
	var nextSlot interface{}
	if requestsToday >= maxRequestsPerDay && oldest != nil {
		nextSlot = *oldest + dayMs
	}
	return map[string]interface{}{
		"requests_today":  requestsToday,
		"request_limit":   maxRequestsPerDay,
		"others_open":     othersOpen,
		"next_slot_at_ms": nextSlot,
	}
}

// JoinListAnsweredMs: how long an ended request is still named in `answered`.
// An approver whose answer landed but whose `device.join_answered` it missed reads here what
// the request became; past this it reads nothing of it, and its own stale row ends expired.
const JoinListAnsweredMs = 24 * 3_600_000

// joinListAnsweredSQL: the account's requests that ended within the window, by what they
// became — approved, denied, withdrawn, expired, and a pending one whose window passed (named
// expired). Ids and statuses only: nothing an approver verifies or acts on. Args: user_id,
// now, now - window (expiry), cutoff ISO (answers).
const joinListAnsweredSQL = `SELECT device_id,
       CASE WHEN status = 'pending' THEN 'expired' ELSE status END AS status
  FROM device_join_requests
 WHERE user_id = ?
   AND ((status = 'pending' AND expires_at_ms <= ? AND expires_at_ms > ?)
     OR (status <> 'pending' AND answered_at IS NOT NULL AND answered_at > ?))`

func joinListCutoffIso(nowMs int64) string {
	return time.UnixMilli(nowMs - JoinListAnsweredMs).UTC().Format("2006-01-02T15:04:05.000Z")
}
