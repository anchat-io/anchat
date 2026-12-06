// attachment-release — handler for the `attachment.release` op
// (oramahost/fileclaims.go).
//
// The uploader's delete for everyone of a DM message lets go of its files:
// `{ attachment_ids, file_ids? }`, at most 32 names in all. A video's thumbnail
// is a claim of its own whose claim id only the uploader's devices can derive,
// so a device names it by its stored
// file id, which every device holding the message has. Each claim of the
// caller's among them is
// marked released (`released_min`), and prune-attachments' claims pass deletes
// its file at once, as a privacy delete (an immediate eviction). That is a
// storage call that can take seconds, so it is never made here: the request
// answers when the release is recorded.
//
// The caller's own claims only — another account's, or one gone already,
// matches nothing and is not counted. Idempotent: a claim released already
// keeps its first minute.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

type request struct {
	AttachmentIDs []string `json:"attachment_ids"`
	FileIDs       []string `json:"file_ids,omitempty"`
}

// releaseSQL marks the caller's own claims among those named, by claim id or
// by stored file id.
const releaseSQL = `UPDATE file_claims SET released_min = ?
 WHERE user_id = ? AND released_min IS NULL
   AND (attachment_id IN (SELECT value FROM json_each(?)) OR file_id IN (SELECT value FROM json_each(?)))`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if n := len(req.AttachmentIDs) + len(req.FileIDs); n < 1 || n > oh.FileReleasesPerCall {
		oh.AckReason("VALIDATION_FAILED", "attachment_ids", false, nil)
		return
	}
	seen := map[string]bool{}
	for _, id := range req.AttachmentIDs {
		if id == "" || len(id) > oh.MaxAttachmentIDLength || seen[id] {
			oh.AckReason("VALIDATION_FAILED", "attachment_ids", false, nil)
			return
		}
		seen[id] = true
	}
	for _, id := range req.FileIDs {
		if !oh.ValidFileID(id) || seen[id] {
			oh.AckReason("VALIDATION_FAILED", "file_ids", false, nil)
			return
		}
		seen[id] = true
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if _, ok := oh.RequireOwnActiveDevice(caller); !ok {
		return
	}
	ids, err := json.Marshal(append([]string{}, req.AttachmentIDs...))
	if err != nil {
		oh.LogError("attachment-release: step:encode")
		oh.AckError("SERVER_ERROR", "the attachment ids could not be encoded", false)
		return
	}
	fileIDs, err := json.Marshal(append([]string{}, req.FileIDs...))
	if err != nil {
		oh.LogError("attachment-release: step:encode")
		oh.AckError("SERVER_ERROR", "the file ids could not be encoded", false)
		return
	}
	res, err := oh.DBTransaction([]oh.DBOp{oh.Exec(releaseSQL, oh.NowMinute(), caller, string(ids), string(fileIDs))})
	if err != nil {
		oh.AckDBError("attachment-release: step:update", err)
		return
	}
	oh.AckOk(map[string]interface{}{"released": res.At(0).RowsAffected})
}
