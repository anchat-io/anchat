// door-revoke — handler for the `door.revoke` op.
//
// An account closes doors it issued: a contact it blocked, a door handed to
// someone it no longer talks to, a batch it replaced. The door's row says it
// was closed (`revoked_min`), and every deposit through it is DOOR_CLOSED from
// then on — the same answer as an unknown or an expired door, so a sender
// cannot tell a block from an expiry. Idempotent: a door closed already, or
// another account's, matches nothing and is not counted.
//
// The server learns "this account closed k doors", never whom they were
// handed to. `capability_revoke` is not used: Orama holds at most 1,000
// revocations per namespace, and a door is closed in our own table.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

const maxDoorsPerRevoke = 128

// revokeDoorsSQL closes the caller's own open doors among those named.
const revokeDoorsSQL = `UPDATE mailbox_doors SET revoked_min = ?
 WHERE user_id = ? AND revoked_min IS NULL AND door_id IN (SELECT value FROM json_each(?))`

type request struct {
	DoorIDs []string `json:"door_ids"`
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
	if len(req.DoorIDs) < 1 || len(req.DoorIDs) > maxDoorsPerRevoke {
		oh.AckReason("VALIDATION_FAILED", "door_ids", false, nil)
		return
	}
	seen := map[string]bool{}
	for _, id := range req.DoorIDs {
		if !oh.IsHex32(id) || seen[id] {
			oh.AckReason("VALIDATION_FAILED", "door_ids", false, nil)
			return
		}
		seen[id] = true
	}
	if !oh.AckDoorRevokeBudgetSpent(caller, len(req.DoorIDs)) {
		return
	}
	ids, err := json.Marshal(req.DoorIDs)
	if err != nil {
		oh.LogError("door-revoke: step:encode")
		oh.AckError("SERVER_ERROR", "the door ids could not be encoded", false)
		return
	}
	res, err := oh.DBTransaction([]oh.DBOp{oh.Exec(revokeDoorsSQL, oh.NowMinute(), caller, string(ids))})
	if err != nil {
		oh.AckDBError("door-revoke: step:update", err)
		return
	}
	oh.AckOk(map[string]interface{}{"revoked": res.At(0).RowsAffected})
}
