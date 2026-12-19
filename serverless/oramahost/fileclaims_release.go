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
// WHO ERASES THEM. Nobody in the request: the same commit queues each released
// claim's file for erasure (QueueReleasedClaimsOp, erasures.go), and
// storage-erase deletes it at once as a privacy delete unless something else
// still holds it, and deletes the claim row the moment its file's deletion is
// confirmed. A change that released claims through a job (a vanish) queues
// them when the job runs (queueClearedClaims), named in the job's data by
// their owner and the minute the change released them at (ClearClaimsJobData):
// no column names a change on a claim, and none is needed, because a claim
// released already keeps its first minute. prune-attachments queues again any
// released claim whose erase was lost.

// ReleaseOwnClaimsSQL releases every claim of `?` (an account) made before the
// request: args the release minute, the account, the request's time (unix ms).
// Bounded like the request's mark of `message_attachments`: by the request's
// time AND the database's clock, so a phone's clock ahead frees nothing sent
// after the tap. A claim carries only its minute, so only a claim of
// a minute wholly before the request's is released: it errs on freeing less —
// a file claimed in the same minute as the tap stays, never one sent after it.
const ReleaseOwnClaimsSQL = `UPDATE file_claims SET released_min = ?
 WHERE ` + HeldClaimWhereSQL + `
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

// queueClearedClaims queues for erasure the files of the claims the clearing
// whose job data is `data` released: its owner's, at its minute. A job whose
// data names no owner released no claim.
func queueClearedClaims(data string) error {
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
	q := QueueClearedClaimsOp(d.Owner, d.ReleasedMin)
	if _, err := DBExecuteV2(q.SQL, q.Args); err != nil {
		return fmt.Errorf("could not queue the claims released: %w", err)
	}
	return nil
}
