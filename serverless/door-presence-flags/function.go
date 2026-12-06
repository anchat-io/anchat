// door-presence-flags — handler for the `door.presence-flags` op.
//
// An account says which of the doors it issued show its presence
// (`mailbox_doors.shows_presence`, read by door-presence): Ghost Trail on, its
// device hides every door it handed, those of the contacts in a conversation it
// excepted included; off, it shows them all. An exception granted or taken back
// flips no door. `{ show: [door_id], hide: [door_id] }`, at most 128 each, none in
// both, none twice: the caller's own doors only — another account's door, or
// one that is gone, matches nothing and is not counted. Idempotent.
//
// The server learns "this account flipped k doors", never whose they are.
// Charged to the account (RATE_LIMITED `door_flags_budget`).
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

const maxDoorsPerSide = 128

// setPresenceSQL sets the flag of the caller's own doors among those named.
const setPresenceSQL = `UPDATE mailbox_doors SET shows_presence = ?
 WHERE user_id = ? AND shows_presence <> ? AND door_id IN (SELECT value FROM json_each(?))`

// The account's budget: one unit a call, configuration here.
const (
	flagCallsPerHour = 120
	flagCallsPerDay  = 1000
)

type request struct {
	Show []string `json:"show"`
	Hide []string `json:"hide"`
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
	if len(req.Show) > maxDoorsPerSide || len(req.Hide) > maxDoorsPerSide || len(req.Show)+len(req.Hide) == 0 {
		oh.AckReason("VALIDATION_FAILED", "door_ids", false, nil)
		return
	}
	seen := map[string]bool{}
	for _, id := range append(append([]string{}, req.Show...), req.Hide...) {
		if !oh.IsHex32(id) || seen[id] {
			oh.AckReason("VALIDATION_FAILED", "door_ids", false, nil)
			return
		}
		seen[id] = true
	}
	if !oh.AckDoorFlagsBudgetSpent(caller, flagCallsPerHour, flagCallsPerDay) {
		return
	}
	show, err1 := json.Marshal(nonNil(req.Show))
	hide, err2 := json.Marshal(nonNil(req.Hide))
	if err1 != nil || err2 != nil {
		oh.LogError("door-presence-flags: step:encode")
		oh.AckError("SERVER_ERROR", "the door ids could not be encoded", false)
		return
	}
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(setPresenceSQL, 1, caller, 1, string(show)),
		oh.Exec(setPresenceSQL, 0, caller, 0, string(hide)),
	})
	if err != nil {
		oh.AckDBError("door-presence-flags: step:update", err)
		return
	}
	oh.AckOk(map[string]interface{}{"shown": res.At(0).RowsAffected, "hidden": res.At(1).RowsAffected})
}

func nonNil(ids []string) []string {
	if ids == nil {
		return []string{}
	}
	return ids
}
