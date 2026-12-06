// door-presence — handler for the `door.presence` op.
//
// A contact polls the presence of the account behind a door it holds (every
// 20 s for the open chat, every 60 s for a few visible rows): `{ status,
// last_seen_min }` while the door shows presence, `{ status: "hidden" }` while
// its owner hides it. Presence used to be gated by the DM relation and pushed
// live; a deposit fan-out per transition would cost a sealed deposit per
// contact device, and a read costs one small answer. Live offline detection
// (1-2 s) becomes the poll's (20-60 s): stated.
//
// GHOST TRAIL ON MEANS HIDDEN TO EVERYONE, WHATEVER THE DOOR FLAG SAYS. Online
// status and last seen are one value for the whole account: while the owner's
// Ghost Trail is on (`user_settings.ghost_trail_enabled`, the server's copy
// `user-settings.update` writes), every door answers hidden, those of the
// contacts in a conversation it excepted included. An exception lifts read
// receipts, mentions and the member list, never presence. It is read with the
// status, in the same query, so a door any device flagged shown (an older
// build showed presence to an excepted contact) cannot show it.
//
// Beside that, the owner chooses PER DOOR (`mailbox_doors.shows_presence`, set
// by `door.presence-flags` from the owner's devices): its devices hide every
// door under Ghost Trail and show them all without it. A hidden door answers
// `hidden`. That tells the contact nothing new: a contact already holds the
// owner's Ghost Trail flag in the encrypted profile.
//
// A contact door only: an intro door is held by strangers and a QR door by
// whoever scanned it, who are shown no presence (VALIDATION_FAILED
// `intro_door`, `qr_door`: a client bug — no client asks).
//
// The status is the owner's own last word (`presence.set`, users.status), and
// `last_seen_min` the minute it was written: the reader judges freshness, as
// every reader of presence always has (presenceFreshness.ts). Public,
// reachable only through the router; budget 240 an hour per door
// (RATE_LIMITED `door_presence_budget`).
//
// LOGGING: a failure the function and the step. No door or account.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	Cap *oh.DoorGrant `json:"__cap"`
}

// presenceSQL: the owner's status, the minute it was set, and its Ghost Trail
// (an account with no settings row has never turned it on).
const presenceSQL = `SELECT COALESCE(status, 'OFFLINE') AS status,
       CAST(strftime('%s', last_seen) AS INTEGER) / 60 AS last_seen_min,
       COALESCE((SELECT s.ghost_trail_enabled FROM user_settings s
                  WHERE s.user_id = users.user_id), 0) AS ghost_trail_enabled
  FROM users WHERE user_id = ?`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	doorID, door, ok := oh.DoorGate(req.Cap, oh.NowMinute(), nil, "door-presence")
	if !ok {
		return
	}
	switch door.Kind {
	case oh.DoorKindContact:
	case oh.DoorKindQR:
		// A QR door is held by whoever scanned it, before it is a contact.
		oh.AckReason("VALIDATION_FAILED", "qr_door", false, nil)
		return
	default:
		oh.AckReason("VALIDATION_FAILED", "intro_door", false, nil)
		return
	}
	if !oh.AckDoorReadBudgetSpent(oh.DoorPresenceBudgetKey(doorID), oh.ReasonDoorPresenceBudget,
		oh.DoorPresencePerHour, "door-presence") {
		return
	}
	if door.ShowsPresence != 1 {
		oh.AckOk(map[string]interface{}{"status": "hidden"})
		return
	}
	var rows []struct {
		Status      string `json:"status"`
		LastSeenMin *int64 `json:"last_seen_min"`
		GhostTrail  int    `json:"ghost_trail_enabled"`
	}
	if err := oh.DBQueryV2(presenceSQL, []interface{}{door.UserID}, &rows); err != nil {
		oh.AckDBError("door-presence: step:presence", err)
		return
	}
	if len(rows) != 1 {
		oh.LogError("door-presence: step:presence an open door of no account")
		oh.AckError("STORAGE_ERROR", "the account behind the door could not be read", true)
		return
	}
	// MUTATION: Ghost Trail unread — a door an older build flagged shown answers
	//   an excepted contact with the owner's status and last seen.
	if rows[0].GhostTrail != 0 {
		oh.AckOk(map[string]interface{}{"status": "hidden"})
		return
	}
	// A minute never written is null, never 0: absent is not the epoch.
	oh.AckOk(map[string]interface{}{"status": rows[0].Status, "last_seen_min": rows[0].LastSeenMin})
}
