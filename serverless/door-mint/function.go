// door-mint — handler for the `door.mint` op.
//
// A door is a capability into the router's socket that a recipient hands a
// correspondent, so the correspondent can deposit into the recipient's
// mailboxes without the server learning who deposits. A capability opens the
// function that minted it, so the ROUTER mints the doors (rpc-router doors.go)
// and hands them here as `__doors` — a field only the router writes (it strips
// any the client sent). This function records them for the account: the
// recipient, the device that issued them, the capability each answers to, its
// expiry. Never to whom a door is handed: the server never knows.
//
// The caller is a finished account whose device stands; the batch is what the
// router mints (32/64/96/128 contact doors, padded so the size says nothing
// more; one intro door; one QR door, a day's life, for a friend QR) and is charged to the account's daily budget
// (oramahost/mailboxbudget.go). The answer hands each door's token back to the
// device that asked: the token passes through, never stored and never logged.
//
// Not idempotent by key: each call is a new batch. A lost answer is doors the
// device never had — their rows are unreachable, and expire.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

// insertDoorsSQL records a batch in one statement (a batch of 128 is more than
// a transaction's statements): one row per element of the JSON list.
const insertDoorsSQL = `INSERT INTO mailbox_doors
   (door_id, user_id, kind, issued_by_device, cap_id, issued_min, expires_min)
 SELECT json_extract(value, '$.door_id'), ?, ?, ?, json_extract(value, '$.cap_id'), ?,
        json_extract(value, '$.expires_min')
   FROM json_each(?)`

type mintedDoor struct {
	DoorID    string `json:"door_id"`
	CapID     string `json:"cap_id"`
	Token     string `json:"token"`
	ExpiresAt int64  `json:"expires_at"`
}

type request struct {
	Kind  string       `json:"kind"`
	Count int          `json:"count"`
	Doors []mintedDoor `json:"__doors"`
}

var contactCounts = map[int]bool{32: true, 64: true, 96: true, 128: true}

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
	switch {
	case req.Kind == "contact" && contactCounts[req.Count]:
	case req.Kind == "intro" && req.Count == 1:
	case req.Kind == oh.DoorKindQR && req.Count == 1:
	case req.Kind == oh.DoorKindQR:
		// A QR door is one door for one friend QR, named apart.
		oh.AckReason("VALIDATION_FAILED", "qr_door_count", false, nil)
		return
	default:
		oh.AckReason("VALIDATION_FAILED", "door_batch", false, nil)
		return
	}
	nowMin := oh.NowMinute()
	if !validDoors(req.Doors, req.Count, nowMin) {
		// The router writes `__doors`, as many as it minted: anything else is
		// not a batch the router made.
		oh.AckReason("VALIDATION_FAILED", "doors", false, nil)
		return
	}
	deviceID, ok := oh.RequireOwnActiveDevice(caller)
	if !ok {
		return
	}
	if !oh.AckDoorMintBudgetSpent(caller, req.Kind, req.Count) {
		return
	}
	rows := make([]map[string]interface{}, len(req.Doors))
	answer := make([]map[string]interface{}, len(req.Doors))
	for i, d := range req.Doors {
		expiresMin := d.ExpiresAt / 60
		rows[i] = map[string]interface{}{"door_id": d.DoorID, "cap_id": d.CapID, "expires_min": expiresMin}
		answer[i] = map[string]interface{}{"door_id": d.DoorID, "token": d.Token, "expires_min": expiresMin}
	}
	list, err := json.Marshal(rows)
	if err != nil {
		oh.LogError("door-mint: step:encode")
		oh.AckError("SERVER_ERROR", "the doors could not be encoded", false)
		return
	}
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(insertDoorsSQL, caller, req.Kind, deviceID, nowMin, string(list)),
	})
	if err != nil {
		oh.AckDBError("door-mint: step:insert", err)
		return
	}
	if res.At(0).RowsAffected != int64(len(rows)) {
		oh.LogError("door-mint: step:insert recorded fewer doors than minted")
		oh.AckError("STORAGE_ERROR", "the doors were not all recorded", true)
		return
	}
	oh.AckOk(map[string]interface{}{"doors": answer})
}

// validDoors: as many doors as the batch, each a door id and a capability id
// of the delivery plane's form, a token, and an expiry still ahead — every
// door id and capability id once.
func validDoors(doors []mintedDoor, count int, nowMin int64) bool {
	if len(doors) != count {
		return false
	}
	seen := map[string]bool{}
	for _, d := range doors {
		if !oh.IsHex32(d.DoorID) || !oh.IsHex32(d.CapID) || d.Token == "" || d.ExpiresAt/60 <= nowMin ||
			seen[d.DoorID] || seen["cap:"+d.CapID] {
			return false
		}
		seen[d.DoorID], seen["cap:"+d.CapID] = true, true
	}
	return true
}
