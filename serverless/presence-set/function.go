// presence-set — handler for the `presence.set` op.
//
// A device writes its account's own status: ONLINE or OFFLINE, on its own
// row (`users.status`, `users.last_seen`), and nothing else. Contacts read it
// through the doors the account handed them (door-presence, while a door shows
// presence). Nothing is published: presence is no longer pushed to the DM
// peers it used to be gated by (that relation is gone), it is polled.
//
// `last_seen` is the MINUTE, as an ISO time at its first second: the bucket
// the delivery plane keeps at rest, and the grain a door-presence answer
// carries (`last_seen_min`). The server's clock, never the client's.
//
// The device asks the account's PresenceCoalescer:
// rapid flips collapse, OFFLINE is never deduped, and Ghost Trail on sends
// OFFLINE. Its heartbeat keeps ONLINE fresh.
//
// GHOST TRAIL ON STORES NOTHING, whatever the device says. The client's guard
// is the client's: an older build, a sibling that has not yet heard of the
// toggle, or a modified client sends ONLINE, and every send stamped
// `last_seen` — a per-minute activity record at rest for an account that asked
// to leave none. The statement that writes asks the server's own flag
// (oramahost.GhostTrailOnSQL): on, it stores OFFLINE with no last seen. The
// trigger `presence_cleared_when_hidden` (migration 0349) clears what was
// stored the moment the flag turns on. After Ghost Trail turns off, last seen
// is empty until the first send, which the toggle makes at once.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	Status string `json:"status"`
}

// ghostOn: the caller's Ghost Trail, read by the statement that writes.
var ghostOn = oh.GhostTrailOnSQL("users.user_id")

// setStatusSQL writes the caller's own status at the database's minute, or
// OFFLINE and no time at all while its Ghost Trail is on. Args: the status, the
// caller.
var setStatusSQL = `UPDATE users
   SET status            = CASE WHEN ` + ghostOn + ` THEN 'OFFLINE' ELSE ? END,
       last_seen         = CASE WHEN ` + ghostOn + ` THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:00.000Z', 'now') END,
       status_updated_at = CASE WHEN ` + ghostOn + ` THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:00.000Z', 'now') END
 WHERE user_id = ?`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if req.Status != "ONLINE" && req.Status != "OFFLINE" {
		oh.AckReason("VALIDATION_FAILED", "status", false, nil)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	res, err := oh.DBTransaction([]oh.DBOp{oh.Exec(setStatusSQL, req.Status, caller)})
	if err != nil {
		// Said, never dropped: the coalescer sends the status again on its next
		// trigger.
		oh.AckDBError("presence-set: step:status_write", err)
		return
	}
	if res.At(0).RowsAffected != 1 {
		oh.LogError("presence-set: step:status_write a finished caller with no row")
		oh.AckError("STORAGE_ERROR", "the account's row was not written", true)
		return
	}
	// No status echoed: under Ghost Trail what was stored is not what was asked,
	// and the device reads nothing from the answer.
	oh.AckOk(map[string]interface{}{})
}
