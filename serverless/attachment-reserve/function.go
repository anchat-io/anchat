// attachment-reserve — handler for `attachment.reserve`. The
// upload job asks it BEFORE a byte of an attachment is uploaded, as a
// pre-signed upload is asked for: the tier's cap for one file and the storage
// quota are judged here, and a refusal is final at the sender's own job — no
// file goes up and no message goes out for an attachment the server would not
// keep.
//
//	Request:  { attachment_id, sealed_bytes }
//	Response: { attachment_id, sealed_bytes, expires_at }
//
// ONLY THE PADDED SIZE. `sealed_bytes` is the size of
// the stored ANCHFILE v2 object, whose plaintext is padded to Padmé: the server
// never learns the plaintext size, and judges the cap and the quota in sealed
// bytes (oh.MaxSealedBytes, oh.CanUploadAttachment). A size no v2 object has is
// refused `sealed_size_not_padded` (oh.PaddedOfSealed).
//
// A grant is a row of `attachment_reservations` (migration 0177), live for
// oh.ReservationTTLMs. `attachment-upload-meta` requires it, binds the stored
// file to it and consumes it in the commit that stores the attachment's row.
//
// THE QUOTA COUNTS WHAT IS PINNED, WHAT A DM CLAIMED AND WHAT IS RESERVED (a
// DM's file is claimed by its uploader, `attachment.claim`,
// oramahost/fileclaims.go). Two reservations sent at
// once cannot each pass against the same used amount: the insert is conditional
// on the quota IN its commit, against the rows that commit sees. The reads
// before it only name the refusal (which cap, which limit).
//
// Re-asking for the same attachment refreshes its reservation (a retry of the
// upload job); an id another account holds is CONFLICT `taken`. No cron prunes
// the table: expired rows go in the commit of the caller's next reservation, and
// a bounded number of anyone's with them (oh.ReservationPruneBatch).
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	AttachmentID string `json:"attachment_id"`
	SealedBytes  int64  `json:"sealed_bytes"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.AttachmentID == "" {
		oh.AckError("VALIDATION_FAILED", "attachment_id required", false)
		return
	}
	// The id becomes a claim's key later (oh.AttachmentIDsIn): the same bound.
	if len(req.AttachmentID) > oh.MaxAttachmentIDLength {
		oh.AckError("VALIDATION_FAILED", "an attachment id is at most 64 characters", false)
		return
	}
	// Only the sizes an ANCHFILE v2 object can have (the reader's inversion):
	// any other size describes no file this app seals, and would let a size
	// that is not padded through.
	if _, ok := oh.PaddedOfSealed(req.SealedBytes); !ok {
		oh.AckErrorWithDetails("VALIDATION_FAILED", "sealed_bytes is not the size of a padded sealed file", false,
			map[string]interface{}{"reason": "sealed_size_not_padded"})
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// An attachment stored already needs no reservation (a retry whose answer
	// was lost after its upload-meta landed), and one of another sender's
	// messages is not the caller's to reserve.
	var stored []struct {
		SenderID string `json:"sender_id"`
	}
	if err := oh.DBQueryV2(
		`SELECT m.sender_id FROM message_attachments ma
		 JOIN messages m ON m.message_id = ma.message_id
		 WHERE ma.attachment_id = ? LIMIT 1`,
		[]interface{}{req.AttachmentID}, &stored,
	); err != nil {
		oh.AckDBError("could not read the attachment", err)
		return
	}
	if len(stored) == 1 {
		if stored[0].SenderID != caller {
			oh.AckReason("CONFLICT", "taken", false, nil)
			return
		}
		oh.AckOk(map[string]interface{}{"attachment_id": req.AttachmentID, "already_stored": true})
		return
	}

	now := oh.NowMillis()
	holder, reserved, claimed, ok := reservationsOf(caller, req.AttachmentID, now)
	if !ok {
		return
	}
	if holder != "" && holder != caller {
		oh.AckReason("CONFLICT", "taken", false, nil)
		return
	}

	tier, err := oh.ResolveTier(caller)
	if err != nil {
		oh.AckTierReadFailed(err)
		return
	}
	used := oh.SumStorageUsedBytes(caller) + reserved + claimed
	if refused(tier, used, req.SealedBytes) {
		return
	}

	limit := oh.StorageQuotaBytes(tier)
	if limit < 0 {
		limit = 1 << 62
	}
	expires := now + oh.ReservationTTLMs
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(`DELETE FROM attachment_reservations WHERE user_id = ? AND expires_at <= ?`, caller, now),
		oh.Exec(`DELETE FROM attachment_reservations
		          WHERE attachment_id IN (SELECT attachment_id FROM attachment_reservations
		                                   WHERE expires_at <= ? LIMIT ?)`,
			now, oh.ReservationPruneBatch),
		// The quota held in the commit itself: what is pinned, what else is
		// reserved and live, and this file, within the tier's quota.
		oh.Exec(`INSERT INTO attachment_reservations
		            (attachment_id, user_id, sealed_bytes, expires_at, created_at)
		          SELECT ?, ?, ?, ?, ?
		           WHERE `+oh.PinnedAttachmentBytesSQL+`
		               + `+oh.FileClaimedBytesSQL+`
		               + (SELECT COALESCE(SUM(r.sealed_bytes), 0) FROM attachment_reservations r
		                  WHERE r.user_id = ? AND r.expires_at > ? AND r.attachment_id <> ?)
		               + ? <= ?
		          ON CONFLICT(attachment_id) DO UPDATE SET
		             sealed_bytes = excluded.sealed_bytes,
		             expires_at = excluded.expires_at
		           WHERE attachment_reservations.user_id = excluded.user_id`,
			req.AttachmentID, caller, req.SealedBytes, expires, now,
			caller, caller, caller, now, req.AttachmentID, req.SealedBytes, limit),
	})
	if err != nil {
		oh.AckDBError("could not record the reservation", err)
		return
	}
	if res.At(2).RowsAffected != 1 {
		// Lost a race: another account's reservation of this id, or another of
		// the caller's that took the quota between the read and the commit.
		holder, reserved, claimed, ok := reservationsOf(caller, req.AttachmentID, now)
		if !ok {
			return
		}
		if holder != "" && holder != caller {
			oh.AckReason("CONFLICT", "taken", false, nil)
			return
		}
		if !refused(tier, oh.SumStorageUsedBytes(caller)+reserved+claimed, req.SealedBytes) {
			oh.AckErrorWithDetails("TIER_GATE", "storage quota exceeded for your tier", false,
				map[string]interface{}{"reason": oh.UploadQuotaFull, "limit_bytes": limit})
		}
		return
	}
	oh.AckOk(map[string]interface{}{
		"attachment_id": req.AttachmentID,
		"sealed_bytes":  req.SealedBytes,
		"expires_at":    expires,
	})
}

// refused answers the refusal of a stored object of `sealed` bytes by a tier
// that holds `used` (sealed bytes), and reports whether it did. Each fact by its
// own reason, with its limit: a file's as the plaintext cap the person is told
// (`limit_bytes`) and the sealed size it allows (`limit_sealed_bytes`).
func refused(tier string, used, sealed int64) bool {
	switch oh.CanUploadAttachment(tier, used, sealed) {
	case oh.UploadFileTooLarge:
		oh.AckErrorWithDetails("TIER_GATE", "the file is over your tier's size limit", false,
			map[string]interface{}{"reason": oh.UploadFileTooLarge, "limit_bytes": oh.MaxFileBytes(tier),
				"limit_sealed_bytes": oh.MaxSealedBytes(tier)})
		return true
	case oh.UploadQuotaFull:
		oh.AckErrorWithDetails("TIER_GATE", "storage quota exceeded for your tier", false,
			map[string]interface{}{"reason": oh.UploadQuotaFull, "limit_bytes": oh.StorageQuotaBytes(tier)})
		return true
	}
	return false
}

// reservationsOf reads who holds the reservation of `attachmentID` ("" for
// nobody), the sealed bytes the caller's OTHER live reservations hold, and
// the bytes of the DM files it claimed and has not released. ok=false when the
// read failed; it has answered.
func reservationsOf(caller, attachmentID string, now int64) (holder string, reserved, claimed int64, ok bool) {
	var rows []struct {
		Holder   string `json:"holder"`
		Reserved int64  `json:"reserved"`
		Claimed  int64  `json:"claimed"`
	}
	if err := oh.DBQueryV2(
		`SELECT COALESCE((SELECT user_id FROM attachment_reservations WHERE attachment_id = ?), '') AS holder,
		        (SELECT COALESCE(SUM(sealed_bytes), 0) FROM attachment_reservations
		          WHERE user_id = ? AND expires_at > ? AND attachment_id <> ?) AS reserved,
		        `+oh.FileClaimedBytesSQL+` AS claimed`,
		[]interface{}{attachmentID, caller, now, attachmentID, caller}, &rows,
	); err != nil {
		oh.AckDBError("could not read the reservations", err)
		return "", 0, 0, false
	}
	if len(rows) != 1 {
		oh.AckError("STORAGE_ERROR", "the reservations could not be read", true)
		return "", 0, 0, false
	}
	return rows[0].Holder, rows[0].Reserved, rows[0].Claimed, true
}
