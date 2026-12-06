// archivekey-fetch-shares — handler for `archivekey.fetch-shares`. READ side.
//
// One device collecting the archive keys it has been handed in one group.
//
// ORDERED, AND DRAINED ON ACK — exactly like `senderkey.fetch-shares`.
//
// An earlier version kept shares forever so a wiped device could re-fetch
// instantly. That is given up deliberately (migration 0054): a sealed share is
// one message of an ordered pairwise stream, and a stream cannot be re-read.
// Keeping the rows meant the recipient re-opened the same envelopes on every
// reconcile, which is not a delivery mechanism, it is a replay.
//
// `ORDER BY created_at` is load-bearing for the same reason. A wiped device
// posts a want instead, which is the path that exists for exactly this.
//
// Returns only rows addressed to the CALLER'S OWN device, each a pairwise-
// ratchet ciphertext only that device's session can open. So the authorization
// below is not what keeps the contents private — the sealing is. It refuses
// non-members because letting a stranger enumerate a group's device list is
// worth denying on its own.
//
// The device id is proven, not claimed: checked against `device_credentials`
// for the calling account (NOT `user_devices` — a different id namespace; using
// it broke the sender-key pull for every device of every account).
//
// IN PAGES: at most oh.KeyMailboxPageRows rows an answer, in
// the order they were written, and `next_cursor` the position after the last
// one while more may follow (null at the end). A mailbox someone filled cannot
// make the fetch time out, and shares the device keeps cannot hide the next.
//
//	Request:  { conversation_id: string, device_id: string, after?: string }
//	Response: { shares: [{share_id, key_id, sender_user_id, sealed_share, created_at}],
//	            next_cursor: string | null }
package main

import oh "anchat/serverless/oramahost"

type request struct {
	ConversationID string `json:"conversation_id"`
	DeviceID       string `json:"device_id"`
	// The `next_cursor` of the page before; absent for the first.
	After string `json:"after"`
}

type shareRow struct {
	ShareID      string `json:"share_id"`
	KeyID        string `json:"key_id"`
	SenderUserID string `json:"sender_user_id"`
	SealedShare  string `json:"sealed_share"`
	CreatedAt    int64  `json:"created_at"`
	RowID        int64  `json:"row_id"`
}

// pageSQL is one page of the device's shares, after the cursor's position, in
// the order they were written. Args: the conversation, the device, the
// cursor's created_at twice and its rowid, the page size.
const pageSQL = `SELECT rowid AS row_id, share_id, key_id, sender_user_id, sealed_share, created_at
	   FROM archive_key_shares
	  WHERE conversation_id = ? AND recipient_device_id = ?
	    AND (created_at > ? OR (created_at = ? AND rowid > ?))
	  ORDER BY created_at ASC, rowid ASC
	  LIMIT ?`

// served is a row as the answer carries it: no rowid, which only the cursor says.
type served struct {
	ShareID      string `json:"share_id"`
	KeyID        string `json:"key_id"`
	SenderUserID string `json:"sender_user_id"`
	SealedShare  string `json:"sealed_share"`
	CreatedAt    int64  `json:"created_at"`
}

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

	afterAt, afterRow, ok := oh.ParseKeyMailboxCursor(req.After)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "after is not a cursor this function wrote", false)
		return
	}

	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	// Not a participant, by name: a device that still holds
	// this conversation as its own reads the reason and converges, never the
	// words. A membership that could not be read is not "not a member".
	member, readable := oh.ParticipationOf(req.ConversationID, caller)
	if !readable {
		oh.AckError("STORAGE_ERROR", "participant lookup failed", true)
		return
	}
	if !member {
		oh.AckErrorWithDetails("AUTH_FORBIDDEN", "not a participant of this conversation", false,
			map[string]interface{}{"reason": oh.ReasonNotAParticipant})
		return
	}
	// The device must be this account's, and not one it removed — one
	// question asked one way everywhere (oh.RequireActiveDevice).
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}

	var rows []shareRow
	if !oh.DBQueryInto(pageSQL,
		[]interface{}{req.ConversationID, req.DeviceID, afterAt, afterAt, afterRow, oh.KeyMailboxPageRows},
		&rows,
	) {
		oh.AckError("STORAGE_ERROR", "share query failed", true)
		return
	}

	// An empty list is an answer, not a failure: this device has been handed
	// nothing here yet. What it does about that — post a want for the key a
	// message names — is its decision, and the server does not guess for it.
	out := make([]served, 0, len(rows))
	for _, r := range rows {
		out = append(out, served{r.ShareID, r.KeyID, r.SenderUserID, r.SealedShare, r.CreatedAt})
	}
	// A full page may have more behind it; a short one is the end.
	var next interface{}
	if len(rows) == oh.KeyMailboxPageRows {
		last := rows[len(rows)-1]
		next = oh.KeyMailboxCursor(last.CreatedAt, last.RowID)
	}
	oh.AckOk(map[string]interface{}{"shares": out, "next_cursor": next})
}
