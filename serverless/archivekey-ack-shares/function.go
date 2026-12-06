// archivekey-ack-shares — handler for `archivekey.ack-shares`.
//
// Empties the part of a device's archive-key mailbox it has durably stored.
// The mirror of `senderkey-ack-shares`, and here for the same reason: a sealed
// share is one message of an ORDERED pairwise stream, and a stream that is
// never drained is re-read rather than delivered. Re-reading it hands the
// ratchet a message it has already consumed, which it refuses — forever.
//
// # THE DELETE IS ACKNOWLEDGED, NOT IMPLICIT
//
// The shortcut is to delete rows as `archivekey.fetch-shares` returns them.
// That throws away the only reason a durable copy exists: a device that fetches
// and then dies before committing must find the share still there. Delivery,
// processing and acknowledgement are three steps, and collapsing the last two
// into the first turns a recoverable crash into history that device can never
// open.
//
// So the client acks only what it has COMMITTED. A refused envelope is left in
// place: a refusal can be about this device's own incomplete state rather than
// the row, and one that becomes openable after a chain refresh must still be
// there to be re-read.
//
// # THE ACK CLOSES THE WANT
//
// The want a share answered is deleted here, in the transaction that deletes
// the share, and no longer by the share's arrival: a member who addressed junk
// to this device used to delete its want with it. A key that did not open from
// what was acked is asked for again by the same reconcile, after this ack.
package main

import (
	"encoding/json"
	"strings"

	oh "anchat/serverless/oramahost"
)

// Bounded for the same reason the distribute side is: one call should not be
// able to name an unbounded list of rows to touch.
const maxAckIDs = 200

type request struct {
	ConversationID string   `json:"conversation_id"`
	DeviceID       string   `json:"device_id"`
	ShareIDs       []string `json:"share_ids"`
}

// wantsAnsweredDelete closes the device's wants for the keys the acked shares
// carry. Args: the conversation and device of the want, then of the shares,
// then the share ids as a JSON array.
const wantsAnsweredDelete = `DELETE FROM archive_key_wants
	  WHERE conversation_id = ? AND requester_device_id = ?
	    AND key_id IN (SELECT key_id FROM archive_key_shares
	                    WHERE conversation_id = ? AND recipient_device_id = ?
	                      AND share_id IN (SELECT value FROM json_each(?)))`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.DeviceID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id and device_id required", false)
		return
	}
	if len(req.ShareIDs) == 0 {
		oh.AckError("VALIDATION_FAILED", "share_ids required", false)
		return
	}
	if len(req.ShareIDs) > maxAckIDs {
		oh.AckError("VALIDATION_FAILED", "too many share_ids", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// The device must belong to the calling account — `device_credentials` is
	// the v2 device table, NOT `user_devices` (legacy push registration, a
	// different id namespace). Without this an account could empty another
	// device's mailbox, stranding it with history it can never open.
	//
	// A failed lookup must not read as "not owned" on this path: reported as
	// AUTH_FORBIDDEN it is non-retryable, the client never acks, the rows
	// linger, and the mailbox goes back to being re-read — the failure this
	// function exists to end. `oh.RequireActiveDevice` keeps the answers apart:
	// removed (final), not registered yet (retry), lookup failed (retry) — one
	// question asked one way everywhere.
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}

	placeholders := make([]string, 0, len(req.ShareIDs))
	args := make([]interface{}, 0, len(req.ShareIDs)+2)
	args = append(args, req.ConversationID, req.DeviceID)
	for _, id := range req.ShareIDs {
		if id == "" {
			continue
		}
		placeholders = append(placeholders, "?")
		args = append(args, id)
	}
	if len(placeholders) == 0 {
		oh.AckError("VALIDATION_FAILED", "share_ids required", false)
		return
	}

	// Scoped to the caller's own device row by row: `recipient_device_id` in
	// the WHERE is what makes a share_id from someone else's mailbox a no-op
	// rather than a delete. The wants the acked shares answered go first, read
	// from those shares before they are gone.
	ids, _ := json.Marshal(req.ShareIDs)
	result, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(wantsAnsweredDelete, req.ConversationID, req.DeviceID, req.ConversationID, req.DeviceID, string(ids)),
		oh.Exec(
			`DELETE FROM archive_key_shares
			  WHERE conversation_id = ? AND recipient_device_id = ?
			    AND share_id IN (`+strings.Join(placeholders, ",")+`)`,
			args...,
		),
	})
	if err != nil {
		oh.AckDBError("archivekey.ack-shares", err)
		return
	}
	rows := result.At(1).RowsAffected

	// Zero deleted is an ordinary outcome, not a failure: two reconciles can
	// race and the second acks what the first already removed. Reported as the
	// count the DB actually changed, never as the number of ids asked for.
	oh.AckOk(map[string]interface{}{"deleted": rows})
}
