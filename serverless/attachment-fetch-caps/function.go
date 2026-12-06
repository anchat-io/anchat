// attachment-fetch-caps — handler for the `attachment.fetch-caps` op. Account
// plane, public groups only.
//
// A file is downloaded with no credential:
// `GET /v1/storage/relayed/files/<file id>` with a fetch capability, which its
// uploader sealed into the message body and which lives as long as the file is
// kept (`lifetime: "file"`). A reader that holds none asks:
// in a DM or a private group, the message's author (a DM event, the devices');
// in a PUBLIC group, the server, which can judge it — the caller is a current
// member of the group whose message holds the file. This function answers
// that:
//
//	Request:  { conversation_id, attachment_id }
//	Response: { caps: [2 tokens], thumb_caps: [2 tokens] (none without a
//	            thumbnail) }
//
// Two caps per stored file, minted by the host's `storage_fetch_cap_mint_file`
// (oh.StorageFileFetchCapMint), each living as long as its file: the file the
// group's message stored (`message_attachments`, not released, its message not
// deleted) and the thumbnail it claimed (`attachment_files`). Refusals, each by its name:
// AUTH_FORBIDDEN `not_a_member`, NOT_FOUND `attachment_not_found` (no such
// file in this group, or no longer stored), CONFLICT `file_claimed` (another
// upload's claim holds it), RATE_LIMITED `fetch_caps_budget`
// (oh.FetchCapsBudgetPerHour per account, every attempt that reaches the read
// charged), STORAGE_ERROR `fetch_cap_mint_failed` (the host minted nothing:
// retryable). It writes nothing but the budget's stamp, and logs nothing.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	AttachmentID   string `json:"attachment_id"`
}

// capsPerObject — the caps one answer mints for each object: two, so a reader
// whose first draw is busy (4 concurrent fetches per cap) has another.
const capsPerObject = 2

// maxConversationIDLength bounds the conversation id before it reaches a read.
const maxConversationIDLength = 64

// fileOfSQL reads, in one statement, whether the caller is a current member
// of the conversation, the stored file and thumbnail of the attachment in it,
// and whether a file claim not released holds either (`claimed`
// A file a DM or a private group carries is its uploader's, and a group
// member who named its id is minted nothing for it — the registration refuses
// it since, and a row registered before is held here). Args: the conversation
// and the caller (membership); the attachment and the conversation (file); the
// attachment and the conversation (thumbnail).
var fileOfSQL = `SELECT x.member, x.file_id, x.thumb_file_id,
	EXISTS (SELECT 1 FROM file_claims fc
	         WHERE fc.file_id IN (x.file_id, x.thumb_file_id) AND fc.released_min IS NULL) AS claimed
	FROM (SELECT CASE WHEN ` + oh.MemberStands("", "").SQL + ` THEN 1 ELSE 0 END AS member,
	COALESCE((SELECT ma.file_id FROM message_attachments ma
	            JOIN messages m ON m.message_id = ma.message_id
	            JOIN attachment_files f ON f.file_id = ma.file_id AND f.attachment_id = ma.attachment_id
	                                   AND f.message_id = ma.message_id AND f.role = 'file'
	           WHERE ma.attachment_id = ? AND m.conversation_id = ?
	             AND m.deleted_at IS NULL AND ma.unpinned_at IS NULL), '') AS file_id,
	COALESCE((SELECT t.file_id FROM attachment_files t
	            JOIN messages m ON m.message_id = t.message_id
	           WHERE t.attachment_id = ? AND t.role = 'thumbnail' AND m.conversation_id = ?
	             AND m.deleted_at IS NULL), '') AS thumb_file_id) x`

// reasonFileClaimed — the file or its thumbnail is held by another upload's
// claim. Final: it is not the group's to hand out.
const reasonFileClaimed = "file_claimed"

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if req.ConversationID == "" || len(req.ConversationID) > maxConversationIDLength {
		oh.AckReason("VALIDATION_FAILED", "conversation_id", false, nil)
		return
	}
	if req.AttachmentID == "" || len(req.AttachmentID) > oh.MaxAttachmentIDLength {
		oh.AckReason("VALIDATION_FAILED", "attachment_id", false, nil)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// Charged before the read: a probe of groups the caller is not in, or of
	// ids that do not exist, costs what an honest ask costs.
	if !oh.AckFetchCapsBudgetSpent(caller) {
		return
	}
	var rows []struct {
		Member      int64  `json:"member"`
		FileID      string `json:"file_id"`
		ThumbFileID string `json:"thumb_file_id"`
		Claimed     *int64 `json:"claimed"`
	}
	if err := oh.DBQueryV2(fileOfSQL, []interface{}{req.ConversationID, caller,
		req.AttachmentID, req.ConversationID, req.AttachmentID, req.ConversationID}, &rows); err != nil {
		oh.AckDBError("could not read the attachment", err)
		return
	}
	if len(rows) != 1 {
		oh.AckError("STORAGE_ERROR", "the attachment could not be read", true)
		return
	}
	if rows[0].Member != 1 {
		oh.AckReason("AUTH_FORBIDDEN", "not_a_member", false, nil)
		return
	}
	if rows[0].FileID == "" {
		oh.AckReason("NOT_FOUND", "attachment_not_found", false, nil)
		return
	}
	// Absent is not "unclaimed": a row without the column was not read whole.
	if rows[0].Claimed == nil {
		oh.AckError("STORAGE_ERROR", "the attachment could not be read", true)
		return
	}
	if *rows[0].Claimed != 0 {
		oh.AckReason("CONFLICT", reasonFileClaimed, false, nil)
		return
	}
	caps, ok := mint(rows[0].FileID)
	if !ok {
		return
	}
	thumbCaps := []string{}
	if rows[0].ThumbFileID != "" {
		if thumbCaps, ok = mint(rows[0].ThumbFileID); !ok {
			return
		}
	}
	oh.AckOk(map[string]interface{}{
		"caps":       caps,
		"thumb_caps": thumbCaps,
	})
}

// mint mints capsPerObject file-bound caps for the stored file `fileID` and
// returns their tokens. ok=false when the host minted nothing; it has answered.
func mint(fileID string) ([]string, bool) {
	minted, ok := oh.StorageFileFetchCapMint(fileID, capsPerObject)
	if !ok {
		oh.AckReason("STORAGE_ERROR", "fetch_cap_mint_failed", true, nil)
		return nil, false
	}
	tokens := make([]string, len(minted))
	for i, c := range minted {
		tokens[i] = c.Token
	}
	return tokens, true
}
