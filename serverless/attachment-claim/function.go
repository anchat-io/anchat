// attachment-claim — handler for the `attachment.claim` op
// (oramahost/fileclaims.go).
//
// A DM's (or a private group's) stored file, claimed by its uploader once it
// is stored: `{ attachment_id, file_id, sealed_bytes }` — the file id the
// storage issued for it (/v1/storage/files, migration 0309). A video's thumbnail is an
// object of its own with a claim of its own: its own reservation and claim
// id, and nothing on either claim names the other, so the claims say "two
// padded objects", never "a video and its frame". The client's thumbnail
// claim id is derived from the thumbnail's key (thumbnailClaim.ts), so the
// server cannot tie it to the file's id; a request that names a
// `thumbnail_file_id` is refused by name. The claim consumes the upload's
// reservation (`attachment.reserve`, judged against the tier's cap and quota
// before a byte went up) and records whose the file is, its stored size and
// until when it is kept — the uploader's tier retention from now. The size
// is
// the padded sealed size (ANCHFILE v2): never the plaintext size, and
// no kind — what the file is stays inside the sealed body.
// Nothing of the message or the conversation it rides in: those are inside the
// DM's sealed body, with the file's key. Group files keep
// `attachment.upload-meta`.
//
// ONE COMMIT, a client write: the claim and the
// reservation's consumption land together, and a claim sent again is answered
// as the first was. Its request key is the attachment id. The guard is the
// caller's live reservation for this sealed size, and the files being no
// group message's; each failure by its own name, final:
// `reservation_missing`, `reservation_expired`, `size_differs_from_reservation`,
// CONFLICT `file_taken` (a group message holds the file). A file id or an
// attachment id another claim holds fails the commit: CONFLICT `taken`.
//
// THE STORED FILE IS MEASURED (oh.AckStoredFileSizeIs): before the
// commit — and only for a caller holding a live reservation of this attachment
// at this size (the stat is an existence and size oracle for any
// file id) — the host's `storage_file_stat` must answer the file complete and
// exactly `sealed_bytes`. A file of another size is refused VALIDATION_FAILED
// `stored_size_differs`, one the namespace does not hold CONFLICT
// `file_not_stored`, both final; one not seen yet, not completed yet, or a stat
// that failed, STORAGE_ERROR (retryable). Nothing is written on any of them.
//
// No event: no device is told of a claim (a download answered 404 marks the
// file released on the device).
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	AttachmentID string `json:"attachment_id"`
	FileID       string `json:"file_id"`
	// ThumbnailFileID is read only to refuse it: a thumbnail is claimed as its
	// own object, never linked to a file's claim.
	ThumbnailFileID *string `json:"thumbnail_file_id,omitempty"`
	SealedBytes     int64   `json:"sealed_bytes"`
}

const (
	// reservedSQL: the caller's live reservation, for this sealed size.
	// Args: the attachment, the caller, the size, now (ms).
	reservedSQL = `EXISTS (SELECT 1 FROM attachment_reservations
	     WHERE attachment_id = ? AND user_id = ? AND sealed_bytes = ? AND expires_at > ?)`
	// notAGroupFileSQL: no group message registered the file. Args: the file
	// id.
	notAGroupFileSQL = `NOT EXISTS (SELECT 1 FROM attachment_files WHERE file_id = ?)`
	// refusalSQL names the guard's failure. Args: the attachment and the
	// caller; the attachment, the caller, now; the file id.
	refusalSQL = `CASE
	    WHEN NOT EXISTS (SELECT 1 FROM attachment_reservations WHERE attachment_id = ? AND user_id = ?)
	      THEN ` + `json_object('result', NULL, 'error', json_object('code', 'CONFLICT', 'message', 'reservation_missing',
	          'retryable', json('false'), 'details', json_object('reason', 'reservation_missing')))` + `
	    WHEN EXISTS (SELECT 1 FROM attachment_reservations WHERE attachment_id = ? AND user_id = ? AND expires_at <= ?)
	      THEN ` + `json_object('result', NULL, 'error', json_object('code', 'CONFLICT', 'message', 'reservation_expired',
	          'retryable', json('false'), 'details', json_object('reason', 'reservation_expired')))` + `
	    WHEN EXISTS (SELECT 1 FROM attachment_files WHERE file_id = ?)
	      THEN ` + `json_object('result', NULL, 'error', json_object('code', 'CONFLICT', 'message', 'file_taken',
	          'retryable', json('false'), 'details', json_object('reason', 'file_taken')))` + `
	    ELSE ` + `json_object('result', NULL, 'error', json_object('code', 'VALIDATION_FAILED', 'message', 'size_differs_from_reservation',
	          'retryable', json('false'), 'details', json_object('reason', 'size_differs_from_reservation')))` + ` END`
	claimSQL = `INSERT INTO file_claims
	    (file_id, user_id, attachment_id, size_bytes, claimed_min, expires_min)
	  SELECT ?, ?, ?, ?, ?, ? WHERE `
	consumeSQL = `DELETE FROM attachment_reservations WHERE attachment_id = ? AND user_id = ? AND `
)

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if req.AttachmentID == "" || len(req.AttachmentID) > oh.MaxAttachmentIDLength {
		oh.AckReason("VALIDATION_FAILED", "attachment_id", false, nil)
		return
	}
	// The file is deleted by this claim's end: only a file id's shape, never a
	// value that reshapes the delete's URL.
	if !oh.ValidFileID(req.FileID) {
		oh.AckReason("VALIDATION_FAILED", "file_id", false, nil)
		return
	}
	// MUTATION: a thumbnail linked to its file's claim — the server reads which
	// objects are a video and its frame.
	if req.ThumbnailFileID != nil {
		oh.AckReason("VALIDATION_FAILED", "thumbnail_file_id", false, nil)
		return
	}
	// Only a size an ANCHFILE v2 object has; the reservation it must match was
	// held to the same (attachment.reserve).
	if _, ok := oh.PaddedOfSealed(req.SealedBytes); !ok {
		oh.AckReason("VALIDATION_FAILED", "sealed_bytes", false, nil)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if _, ok := oh.RequireOwnActiveDevice(caller); !ok {
		return
	}
	w, done := oh.BeginWrite("attachment.claim", caller, req.AttachmentID, req)
	if done {
		return
	}
	// THE RESERVATION FIRST: the stat below tells "not held",
	// "held elsewhere", "another size" and "exactly S bytes" apart for any
	// content id, so it answers only a caller holding a live reservation of
	// this attachment at this sealed size — one it paid for in quota. Without
	// one the claim is refused by the commit guard's own names, before any
	// stat; the commit holds the guard again.
	if !reservationHeld(req.AttachmentID, caller, req.SealedBytes, oh.NowMillis()) {
		return
	}
	// THE STORED FILE IS MEASURED: complete and exactly the sealed
	// size reserved, or the quota counts a reservation while a larger file is
	// kept. Measured after the record (a claim that landed is answered from it)
	// and before the commit; a failed stat is retried, never taken for a match.
	if !oh.AckStoredFileSizeIs(req.FileID, req.SealedBytes, "file") {
		return
	}
	// The tier is read strictly: the claim's retention is
	// decided once, and a read that failed is said, never FREE for a paying
	// uploader.
	tier, ok := oh.ResolveTierStrict(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "the uploader's tier could not be read", true)
		return
	}
	nowMs := oh.NowMillis()
	nowMin := nowMs / 60000
	expires := nowMin + oh.FileRetentionMinutes(tier)
	guard := oh.AndCond(
		oh.Cond{SQL: reservedSQL, Args: []interface{}{req.AttachmentID, caller, req.SealedBytes, nowMs}},
		oh.Cond{SQL: notAGroupFileSQL, Args: []interface{}{req.FileID}},
	)
	refused := oh.RefusedFrom(refusalSQL, req.AttachmentID, caller, req.AttachmentID, caller, nowMs,
		req.FileID)
	applied := w.Applied()
	change := []oh.DBOp{
		oh.Exec(claimSQL+applied.SQL, append([]interface{}{req.FileID, caller, req.AttachmentID, req.SealedBytes,
			nowMin, expires}, applied.Args...)...),
		oh.Exec(consumeSQL+applied.SQL, append([]interface{}{req.AttachmentID, caller}, applied.Args...)...),
	}
	// No avatar can be named (by shape since migration
	// 0309): an avatar is a content id, never a stored file id.
	w.Commit(oh.Write{
		Guard:  guard,
		Change: change,
	}, oh.Done(map[string]interface{}{"attachment_id": req.AttachmentID, "expires_min": expires}), refused)
}

// reservationHeld reports whether `caller` holds a live reservation of
// `attachmentID` at `sealedBytes`; otherwise it has answered by the guard's
// names — CONFLICT reservation_missing, CONFLICT reservation_expired,
// VALIDATION_FAILED size_differs_from_reservation (all final) — or
// STORAGE_ERROR (retryable) when the read failed, never "held" on a failure.
func reservationHeld(attachmentID, caller string, sealedBytes, nowMs int64) bool {
	var rows []struct {
		SealedBytes int64 `json:"sealed_bytes"`
		ExpiresAt   int64 `json:"expires_at"`
	}
	if !oh.DBQueryInto(
		`SELECT sealed_bytes, expires_at FROM attachment_reservations WHERE attachment_id = ? AND user_id = ?`,
		[]interface{}{attachmentID, caller}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "the reservation could not be read", true)
		return false
	}
	switch {
	case len(rows) == 0:
		oh.AckReason("CONFLICT", "reservation_missing", false, nil)
	case rows[0].ExpiresAt <= nowMs:
		oh.AckReason("CONFLICT", "reservation_expired", false, nil)
	case rows[0].SealedBytes != sealedBytes:
		oh.AckReason("VALIDATION_FAILED", "size_differs_from_reservation", false, nil)
	default:
		return true
	}
	return false
}
