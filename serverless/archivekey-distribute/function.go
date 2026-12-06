// archivekey-distribute — handler for `archivekey.distribute`. WRITE side.
//
// A member handing an archive key to one or more devices. Two callers, one
// shape:
//
//   - The admitting device, at the moment a member is approved, wrapping the
//     CURRENT key so live traffic works immediately rather than after a round
//     trip. One wrap per new device — not per key, and not per member.
//   - Any holder answering a want. One wrap for one device, for one key it
//     happens to have.
//
// THE FAN-OUT THAT IS NOT HERE IS THE WHOLE POINT. v1 wrapped every key the
// group ever had for every member on every membership change: O(members × keys)
// performed by a single device that had to be online and hold them all. Nothing
// in this function ever iterates the group.
//
// THE WANT IS CLOSED BY THE RECIPIENT'S ACK, NOT BY AN ANSWER.
//
// An answer used to delete the want in the same transaction as the share, so a
// member who sent junk addressed to a device deleted that device's want, and
// every holder stopped answering it. A want answered by a share the recipient
// has not acked yet is not listed to holders (`archivekey.wants`), so other
// holders still do not wrap the same key again; it is deleted when the
// recipient acks the share (`archivekey.ack-shares`), and a recipient whose
// share did not open asks again in the same reconcile.
//
// The share is deleted when the recipient ACKS it (`archivekey.ack-shares`),
// and never before. The KEY is what is permanent — it lives on the device that
// collected it, and the history it opens is untouched. What expires is the
// wrapping, which is a delivery detail: an earlier design kept shares forever so
// a wiped device could re-fetch, and that meant the recipient re-read the same
// ordered ratchet stream on every reconcile (migration 0054).
//
//	Request:  { conversation_id, key_id, entries: [{recipient_device_id, share_id, sealed_share}] }
//	Response: { stored: int, refused_recipients: [device_id] }
package main

import oh "anchat/serverless/oramahost"

// The most envelopes one call carries. DERIVED, not chosen
// (scripts/wire-sizes-codegen.mjs, src/data/crypto/v2/wireSizes.json): the
// database body's worth of the largest control envelope, and also the
// statements one transaction holds, because this call writes two per entry in
// ONE transaction. It was a hand-written 200, which is 400 statements: over the
// 100 a transaction holds, so a hand-over of more than 50 devices was refused
// whole by DBTransaction. A group is unlimited on the paid tiers; the client
// queues what is past the bound as rows of its own.
const maxEntries = oh.ArchiveDistributeMaxEntries

type entry struct {
	RecipientDeviceID string `json:"recipient_device_id"`
	SealedShare       string `json:"sealed_share"`
	// The sender's own id for this envelope. What makes two envelopes to one
	// device two rows rather than one overwriting the other — see migration
	// 0054 for the two failures that caused.
	ShareID string `json:"share_id"`
}

type request struct {
	ConversationID string  `json:"conversation_id"`
	KeyID          string  `json:"key_id"`
	Entries        []entry `json:"entries"`
	SenderDeviceID *string `json:"sender_device_id"`
}

// entryOps are the statements one envelope costs: its row, written only by
// an accepted, current member and only to a standing device of a current
// participant (a mailbox takes envelopes only from the group,
// for the group). oh.WireArchiveOpsPerEntry of them, which the bound above
// counts.
//
// The sealing device is recorded with the row (migration 0337): a share hides its want from the
// other holders only while that device stands (oh.ShareHidesWantSQL), and the device's removal
// deletes it (oh.RevokePurgeOps). Never "": RequireActiveDevice refuses an empty device id
// (its standing is "unknown", answered DEVICE_NOT_REGISTERED) before anything is written, so
// every share this writes names a standing device; only rows from before 0337 carry none.
func entryOps(conversationID, keyID, caller, senderDeviceID string, now int64, e entry) []oh.DBOp {
	return []oh.DBOp{
		// DO NOTHING on the envelope's own id, which is a retry landing twice —
		// never an overwrite of a DIFFERENT envelope. A sealed share is one
		// message of an ordered pairwise stream: replacing one with another
		// discards a message out of that stream, and the recipient can then
		// place neither. Migration 0054 has both failures that caused.
		oh.Exec(shareInsertSQL,
			conversationID, e.ShareID, keyID, e.RecipientDeviceID, caller, senderDeviceID, e.SealedShare, now,
			conversationID, caller, e.RecipientDeviceID, conversationID,
		),
	}
}

// shareInsertSQL stores one envelope. Args: the row's eight, then
// KeyMailboxSenderSQL's and KeyMailboxRecipientSQL's.
var shareInsertSQL = `INSERT INTO archive_key_shares ` +
	`(conversation_id, share_id, key_id, recipient_device_id, sender_user_id, sender_device_id, sealed_share, created_at) ` +
	`SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ` + oh.KeyMailboxSenderSQL + ` AND ` + oh.KeyMailboxRecipientSQL +
	` ON CONFLICT(conversation_id, recipient_device_id, share_id) DO NOTHING`

// notStoredSQL reads, for an envelope whose insert wrote nothing, whether the
// caller is still a member, whether its recipient stands, and whether the
// envelope is already there (a retry). Args: KeyMailboxSenderSQL's,
// KeyMailboxRecipientSQL's, then the share's conversation, device and id.
var notStoredSQL = `SELECT ` + oh.KeyMailboxSenderSQL + ` AS member,
	        ` + oh.KeyMailboxRecipientSQL + ` AS stands,
	        EXISTS (SELECT 1 FROM archive_key_shares
	                 WHERE conversation_id = ? AND recipient_device_id = ? AND share_id = ?) AS held`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.KeyID == "" || len(req.Entries) == 0 {
		oh.AckError("VALIDATION_FAILED", "conversation_id, key_id and entries required", false)
		return
	}
	if len(req.Entries) > maxEntries {
		oh.AckError("VALIDATION_FAILED", "too many entries in one distribution", false)
		return
	}
	for _, e := range req.Entries {
		if e.RecipientDeviceID == "" || e.SealedShare == "" || e.ShareID == "" {
			oh.AckError("VALIDATION_FAILED", "entry missing device id, share id or payload", false)
			return
		}
		// An envelope larger than the largest control envelope is no key,
		// only weight in a victim's mailbox.
		if len(e.SealedShare) > oh.MaxSealedShareBytes {
			oh.AckError("VALIDATION_FAILED", "sealed_share larger than any archive key envelope", false)
			return
		}
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// The device that sealed this may write as this account (see
	// oh.RequireActiveDevice). Required; "" for an unprovisioned install.
	if req.SenderDeviceID == nil {
		oh.AckError("VALIDATION_FAILED", "sender_device_id required (empty for an unprovisioned install)", false)
		return
	}
	if !oh.RequireActiveDevice(caller, *req.SenderDeviceID) {
		return
	}
	// Only a member may hand out a key of this group. Note what this check is
	// NOT doing: it does not establish that the bytes inside are the key they
	// claim to be. Nothing server-side can — the share is sealed. The RECIPIENT
	// verifies, because `key_id` is the hash of the key material, and bytes that
	// do not hash to the id it was filed under are refused there. That is why
	// the v1 substitution bug cannot recur: the server is not trusted with it.
	if !oh.IsParticipant(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "not a participant of this conversation", false)
		return
	}

	// Charged per call, before anything is written.
	if !oh.AckKeyMailboxBudgetSpent(caller, "archivekey-distribute") {
		return
	}

	now := oh.NowMillis()
	ops := make([]oh.DBOp, 0, len(req.Entries)*oh.WireArchiveOpsPerEntry)
	for _, e := range req.Entries {
		ops = append(ops, entryOps(req.ConversationID, req.KeyID, caller, *req.SenderDeviceID, now, e)...)
	}

	result, err := oh.DBTransaction(ops)
	if err != nil {
		// Surfaced, never swallowed: a share that silently failed to store is a
		// message that never opens, and nothing later can tell that from a key
		// that was never sent.
		oh.AckDBError("failed to store archive key shares", err)
		return
	}
	stored, refused, ok := judgeNotStored(req, caller, result)
	if !ok {
		return
	}

	// Tell the recipients rather than making them poll. A device that posted a
	// want is, by definition, looking at something it cannot read.
	//
	// Ephemeral, like the want it answers: key delivery is not events-log
	// history, so a wake pointing at a seq would send the client to pull a log
	// that never held this. See `archivekey-want` for the full argument.
	if stored > 0 && !oh.PubSubPublishEvent(
		"conversation/"+req.ConversationID,
		map[string]interface{}{
			"type":            "archive-key.delivered",
			"conversation_id": req.ConversationID,
			"key_id":          req.KeyID,
			"timestamp":       now,
		},
	) {
		// The shares are stored and the ack stays ok; only the wake is lost, so
		// an open chat waits until it is reopened. Not silent.
		oh.LogError("archivekey-distribute: archive-key.delivered publish failed for " + req.ConversationID)
	}

	oh.AckOk(map[string]interface{}{"stored": stored, "refused_recipients": refused})
}

// judgeNotStored names every envelope the commit did not write: a retry of
// one already held is stored; one addressed to a device that is not a standing
// device of a current participant is refused by its device id, the rest still
// delivered; a caller who stopped being a member is refused whole. ok=false
// when it has answered.
func judgeNotStored(req request, caller string, result oh.DBTransactionResult) (stored int, refused []string, ok bool) {
	refused = []string{}
	for i, e := range req.Entries {
		if result.At(i*oh.WireArchiveOpsPerEntry).RowsAffected == 1 {
			stored++
			continue
		}
		var why []struct {
			Member int `json:"member"`
			Stands int `json:"stands"`
			Held   int `json:"held"`
		}
		if !oh.DBQueryInto(notStoredSQL, []interface{}{
			req.ConversationID, caller, e.RecipientDeviceID, req.ConversationID,
			req.ConversationID, e.RecipientDeviceID, e.ShareID,
		}, &why) || len(why) != 1 {
			oh.AckError("STORAGE_ERROR", "could not read why a share was not stored", true)
			return 0, nil, false
		}
		switch {
		case why[0].Held == 1:
			stored++
		case why[0].Member == 0:
			oh.AckReason("AUTH_FORBIDDEN", oh.ReasonNotAParticipant, false, nil)
			return 0, nil, false
		case why[0].Stands == 0:
			refused = append(refused, e.RecipientDeviceID)
		default:
			oh.AckError("STORAGE_ERROR", "a share was not stored and nothing says why", true)
			return 0, nil, false
		}
	}
	return stored, refused, true
}
