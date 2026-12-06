// door-ring-flags — handler for the `door.ring-flags` op.
//
// A call block of a person is the blocker's own account record (`call-block`),
// which the server cannot read; what the server judges is a flag on each door
// the blocker handed that person (`mailbox_doors.rings`): a ring through a door
// with `rings = 0` is refused opaquely, with no push. A door is minted
// with `rings = 0` (migration 0244): the
// issuer raises it here for a door it hands with its ring key to a contact
// (this op queued as that hand-over's parent), so a private group's co-member holding a
// contact door cannot ring through it. The blocker's device silences a
// person's doors when it blocks, and raises them again on unblock. Only the
// issuer's own doors move (`user_id` is the caller): another account's door
// matches nothing.
//
// `{ ring: [door_id], silence: [door_id] }`, at most 128 each, none in both,
// none twice, as door-presence-flags: the caller's own doors only — another
// account's door, or one that is gone, matches nothing. Idempotent; last one
// wins (the router runs it in order, the outbox orders it per peer).
//
// The server learns "this account flipped k doors", never whose they are.
// Charged to the account's door-flag budget, shared with the presence flags
// (RATE_LIMITED `door_flags_budget`).
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

const maxDoorsPerSide = 128

// setRingsSQL sets the flag of the caller's own doors among those named.
const setRingsSQL = `UPDATE mailbox_doors SET rings = ?
 WHERE user_id = ? AND rings <> ? AND door_id IN (SELECT value FROM json_each(?))`

// The account's door-flag budget: the key and the figures of
// door-presence-flags, which spends the same budget.
const (
	flagCallsPerHour = 120
	flagCallsPerDay  = 1000
)

type request struct {
	Ring    []string `json:"ring"`
	Silence []string `json:"silence"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if _, ok := oh.RequireOwnActiveDevice(caller); !ok {
		return
	}
	if len(req.Ring) > maxDoorsPerSide || len(req.Silence) > maxDoorsPerSide || len(req.Ring)+len(req.Silence) == 0 {
		oh.AckReason("VALIDATION_FAILED", "door_ids", false, nil)
		return
	}
	seen := map[string]bool{}
	for _, id := range append(append([]string{}, req.Ring...), req.Silence...) {
		if !oh.IsHex32(id) || seen[id] {
			oh.AckReason("VALIDATION_FAILED", "door_ids", false, nil)
			return
		}
		seen[id] = true
	}
	if !oh.AckDoorFlagsBudgetSpent(caller, flagCallsPerHour, flagCallsPerDay) {
		return
	}
	ring, err1 := json.Marshal(nonNil(req.Ring))
	silence, err2 := json.Marshal(nonNil(req.Silence))
	if err1 != nil || err2 != nil {
		oh.LogError("door-ring-flags: step:encode")
		oh.AckError("SERVER_ERROR", "the door ids could not be encoded", false)
		return
	}
	if _, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(setRingsSQL, 1, caller, 1, string(ring)),
		oh.Exec(setRingsSQL, 0, caller, 0, string(silence)),
	}); err != nil {
		oh.AckDBError("door-ring-flags: step:update", err)
		return
	}
	oh.AckOk(map[string]interface{}{})
}

func nonNil(ids []string) []string {
	if ids == nil {
		return []string{}
	}
	return ids
}
