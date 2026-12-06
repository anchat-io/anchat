package oramahost

import (
	"encoding/json"
	"fmt"
)

// "FREE UP SPACE" RELEASES A DM'S FILES TOO.
//
// A DM's and a private group's files are not `message_attachments`
// rows: they are their uploader's claims (`file_claims`, fileclaims.go). The
// uploader's "Free up space" (`storage.clear-attachments`) releases them in its
// own commit, by the mechanism `attachment.release` uses for one message's
// files: `released_min` set, a claim released already keeping its first minute.
//
// WHO UNPINS THEM. The clearing's own job (JobClearAttachments, run by
// fanout-sweep every minute under its deadline, backed off and given up by the
// owed-job rules: backOff, maxJobAttempts) — after the marked rows, the claims
// that request released, named in the job's data by their owner and the minute
// the request released them at (ClearClaimsJobData): no column names a
// clearing on a claim, and none is needed, because a claim released already
// keeps its first minute, so the pair names exactly what that commit released
// (and, at worst, a claim the same owner released by a delete for everyone in
// that same minute — due for the same immediate unpin). Each claim's object (a
// file, or a thumbnail, which is a claim of its own) is deleted at once (a privacy delete) unless something else
// holds it (FileInUseElsewhere, as prune-attachments asks), and the claim row is
// deleted the moment its file's deletion is confirmed, so `releasing_bytes` falls
// claim by claim.
//
// A job given up (its owed row deleted after maxJobAttempts) leaves its
// remaining claims released and standing: still pinned, so still counted as
// used (FileReleasedBytesSQL), no longer as being released (the card offers the
// button again), and reclaimed by prune-attachments' claims pass, the safety
// net that reclaims every released claim at its next run.

// ReleaseOwnClaimsSQL releases every claim of `?` (an account) made before the
// request: args the release minute, the account, the request's time (unix ms).
// Bounded like the request's mark of `message_attachments`: by the request's
// time AND the database's clock, so a phone's clock ahead frees nothing sent
// after the tap. A claim carries only its minute, so only a claim of
// a minute wholly before the request's is released: it errs on freeing less —
// a file claimed in the same minute as the tap stays, never one sent after it.
const ReleaseOwnClaimsSQL = `UPDATE file_claims SET released_min = ?
 WHERE user_id = ? AND released_min IS NULL
   AND claimed_min < CAST(MIN(?, unixepoch('now') * 1000) / 60000 AS INTEGER)`

// ReleaseOwnClaims is ReleaseOwnClaimsSQL for `userID` and the request's time,
// released at `releasedMin`, for a write's commit. The same minute goes in the
// job's data (ClearClaimsJobData).
func ReleaseOwnClaims(userID string, requestedMs, releasedMin int64) DBOp {
	return Exec(ReleaseOwnClaimsSQL, releasedMin, userID, requestedMs)
}

// ClearClaimsJobData is the data of the clearing job that names the claims its
// request released: `owner`'s, released at `releasedMin`.
func ClearClaimsJobData(owner string, releasedMin int64) map[string]interface{} {
	return map[string]interface{}{"owner": owner, "released_min": releasedMin}
}

// clearingOwedSQL: a clearing job still owed names the claim `fc` (its owner
// and its release minute). No args. A job's data that is not JSON names no
// claim (json_extract would fail the whole read).
const clearingOwedSQL = `EXISTS (SELECT 1 FROM fanout_owed o
	   WHERE o.kind = 'job' AND o.event_type = 'storage.clear-attachments'
	     AND CASE WHEN json_valid(o.data) THEN json_extract(o.data, '$.owner') END = fc.user_id
	     AND CASE WHEN json_valid(o.data) THEN json_extract(o.data, '$.released_min') END = fc.released_min)`

// FileReleasedBytesSQL reads, for `?` (an account), the bytes of its claims
// released and not yet reclaimed (`released`: still pinned, counted as used by
// storage.usage, never by the quota, which a release frees at once), and of
// those, the bytes a clearing job still owed is unpinning (`releasing`).
const FileReleasedBytesSQL = `SELECT COALESCE(SUM(fc.size_bytes), 0) AS released,
	        COALESCE(SUM(CASE WHEN ` + clearingOwedSQL + ` THEN fc.size_bytes ELSE 0 END), 0) AS releasing
	 FROM file_claims fc
	 WHERE fc.user_id = ? AND fc.released_min IS NOT NULL`

// SumFileReleasedBytes reads FileReleasedBytesSQL for `userID`. ok=false when
// the read failed: an absent measurement is never answered as 0.
func SumFileReleasedBytes(userID string) (released, releasing int64, ok bool) {
	var rows []struct {
		Released  int64 `json:"released"`
		Releasing int64 `json:"releasing"`
	}
	if err := DBQueryV2(FileReleasedBytesSQL, []interface{}{userID}, &rows); err != nil || len(rows) != 1 {
		return 0, 0, false
	}
	return rows[0].Released, rows[0].Releasing, true
}

// clearClaimsPage is how many claims one read of the job returns: a page, not
// a bound on the run, which its deadline bounds.
const clearClaimsPage = 20

// clearedClaimsSQL: the claims a clearing released, after the keyset `?`.
// Args: the owner, the release minute, the keyset ("" first), the page size.
const clearedClaimsSQL = `SELECT file_id, attachment_id FROM file_claims
	 WHERE user_id = ? AND released_min = ? AND file_id > ?
	 ORDER BY file_id LIMIT ?`

// deleteClearedClaimSQL ends a claim whose file's deletion was confirmed.
// Args: the stored file id, the attachment.
const deleteClearedClaimSQL = `DELETE FROM file_claims WHERE file_id = ? AND attachment_id = ? AND released_min IS NOT NULL`

// unpinClearedClaims unpins the claims the clearing whose job data is `data`
// released, and deletes each once its unpin is confirmed. Like the rows: the
// first failure stops the run and leaves the job owed (backed off, given up by
// maxJobAttempts); errMoreOwed when the deadline leaves no room for a call. A
// job whose data names no owner released no claim.
func unpinClearedClaims(data string, deadlineMs int64) error {
	var d struct {
		Owner       string `json:"owner"`
		ReleasedMin int64  `json:"released_min"`
	}
	if data != "" && data != "null" {
		if err := json.Unmarshal([]byte(data), &d); err != nil {
			return fmt.Errorf("a clearing job's data is not readable: %q", data)
		}
	}
	if d.Owner == "" {
		return nil
	}
	after := ""
	for {
		var page []struct {
			FileID       string `json:"file_id"`
			AttachmentID string `json:"attachment_id"`
		}
		if err := DBQueryV2(clearedClaimsSQL, []interface{}{d.Owner, d.ReleasedMin, after, clearClaimsPage}, &page); err != nil {
			return fmt.Errorf("could not read the claims to unpin: %w", err)
		}
		for _, c := range page {
			if err := releaseClaimedFile(c.AttachmentID, c.FileID, deadlineMs); err != nil {
				return err
			}
			if _, err := DBExecuteV2(deleteClearedClaimSQL, []interface{}{c.FileID, c.AttachmentID}); err != nil {
				// Unpinned, the claim still standing: the next run unpins again
				// (nothing) and deletes it.
				return fmt.Errorf("unpinned claim %s, not deleted: %w", c.AttachmentID, err)
			}
		}
		if len(page) < clearClaimsPage {
			return nil
		}
		after = page[len(page)-1].FileID
	}
}

// releaseClaimedFile deletes, for a clearing, the stored file `fileID` of the
// claim of `attachmentID` — never one something else still holds
// (FileInUseElsewhere, as prune-attachments asks), which is kept and is no
// failure.
func releaseClaimedFile(attachmentID, fileID string, deadlineMs int64) error {
	inUse, ok := FileInUseElsewhere(fileID, attachmentID)
	if !ok {
		return fmt.Errorf("could not tell whether claim %s's file is in use", attachmentID)
	}
	return releaseFile(attachmentID, fileID, inUse, deadlineMs)
}
