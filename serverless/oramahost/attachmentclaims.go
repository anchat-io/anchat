package oramahost

// Which message an attachment id belongs to (migration 0108).
//
// The id is the sender's choice and is read by every member from the
// message's metadata, so it is bound to its message on the server, in the
// commit that stores the message. Shared by message-create (claims),
// message-edit and attachment-upload-meta (accept an id only for the message
// that holds it).

import (
	"encoding/json"
	"errors"
	"strings"
)

// The client sends at most 5 attachments per message (MAX_ATTACHMENTS in
// src/ui/ChatInput/useAttachmentPicker.ts) under UUIDs (36 characters). These
// bound what one message may claim — claims are never deleted — with room no
// honest message reaches.
const (
	MaxAttachmentsPerMessage = 10
	MaxAttachmentIDLength    = 64
)

// AttachmentIDsIn returns the attachment ids a message's metadata names, in
// order. Metadata with no attachments names none. Refused, by name: metadata
// that is not a JSON object, `attachments` that is not a list, an id that is
// not a non-empty string or is longer than MaxAttachmentIDLength, the same id
// twice, more than MaxAttachmentsPerMessage ids. A descriptor with no id names
// none — the client renders nothing for it.
func AttachmentIDsIn(metadata string) ([]string, error) {
	refs, err := AttachmentsIn(metadata)
	if err != nil {
		return nil, err
	}
	ids := make([]string, len(refs))
	for i, r := range refs {
		ids[i] = r.ID
	}
	return ids, nil
}

// AttachmentRef is one attachment a message names: its id, and the stored
// file ids of its file and of its thumbnail's ("" when it names none).
type AttachmentRef struct {
	ID              string
	FileID          string
	ThumbnailFileID string
}

// AttachmentsIn is AttachmentIDsIn with each attachment's files: `encrypted_file_url` and `thumbnail_url`, each a stored file's id
// (migration 0309). Refused, by name, besides AttachmentIDsIn's refusals: a
// file named that is not a stored file id (a content id among them).
func AttachmentsIn(metadata string) ([]AttachmentRef, error) {
	if strings.TrimSpace(metadata) == "" {
		return nil, nil
	}
	var meta map[string]json.RawMessage
	if err := json.Unmarshal([]byte(metadata), &meta); err != nil {
		return nil, errors.New("metadata is not a JSON object")
	}
	raw, ok := meta["attachments"]
	if !ok || string(raw) == "null" {
		return nil, nil
	}
	var list []map[string]interface{}
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, errors.New("metadata attachments is not a list of objects")
	}
	refs := make([]AttachmentRef, 0, len(list))
	seen := make(map[string]bool, len(list))
	for _, a := range list {
		v, present := a["attachment_id"]
		if !present || v == nil {
			continue
		}
		id, isString := v.(string)
		if !isString || id == "" || len(id) > MaxAttachmentIDLength {
			return nil, errors.New("an attachment id must be a non-empty string of at most 64 characters")
		}
		if seen[id] {
			return nil, errors.New("the same attachment id is named twice")
		}
		seen[id] = true
		file, err := fileOf(a["encrypted_file_url"])
		if err != nil {
			return nil, err
		}
		thumb, err := fileOf(a["thumbnail_url"])
		if err != nil {
			return nil, err
		}
		refs = append(refs, AttachmentRef{ID: id, FileID: file, ThumbnailFileID: thumb})
		if len(refs) > MaxAttachmentsPerMessage {
			return nil, errors.New("a message names at most 10 attachments")
		}
	}
	return refs, nil
}

// fileOf: the stored file id a descriptor's file field names — "" for none.
func fileOf(v interface{}) (string, error) {
	if v == nil {
		return "", nil
	}
	s, ok := v.(string)
	if !ok {
		return "", errors.New("an attachment's file is not a string")
	}
	if s == "" {
		return "", nil
	}
	if !ValidFileID(s) {
		return "", errors.New("an attachment's file is not a stored file id")
	}
	return s, nil
}

// AttachmentClaimsQuery reads who holds each of `ids`. With no ids it is a
// query that matches nothing, so a read batch keeps its positions.
func AttachmentClaimsQuery(ids []string) DBOp {
	if len(ids) == 0 {
		return Query(`SELECT attachment_id, message_id FROM attachment_claims WHERE 0`)
	}
	args := make([]interface{}, len(ids))
	marks := make([]string, len(ids))
	for i, id := range ids {
		args[i] = id
		marks[i] = "?"
	}
	return Query(
		`SELECT attachment_id, message_id FROM attachment_claims
		 WHERE attachment_id IN (`+strings.Join(marks, ", ")+`)`,
		args...,
	)
}

// HeldByAnother reports whether any of the claim rows read by
// AttachmentClaimsQuery belongs to a message other than `messageID`.
func HeldByAnother(rows []map[string]interface{}, messageID string) bool {
	for _, r := range rows {
		if holder, _ := r["message_id"].(string); holder != messageID {
			return true
		}
	}
	return false
}

// UnclaimedOf returns the ids no claim row holds.
func UnclaimedOf(ids []string, rows []map[string]interface{}) []string {
	held := make(map[string]bool, len(rows))
	for _, r := range rows {
		if id, ok := r["attachment_id"].(string); ok {
			held[id] = true
		}
	}
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if !held[id] {
			out = append(out, id)
		}
	}
	return out
}

// ClaimAttachmentOps claims `ids` for the message, for the commit that stores
// it. A plain INSERT on purpose: a claim another commit took meanwhile fails
// this one rather than being skipped, so the message is never stored naming
// an id it does not hold.
//
// Each file the attachments name — the file and its thumbnail's — is claimed
// for the message too (attachment_files), by a plain INSERT:
// a file another message named fails this commit, and no account can ever
// register, hold or release a file it did not send.
//
// `applied` holds the claims back from a write its guard refused (a message into a request not accepted yet): a refused message claims nothing,
// and a file it names is not read as one another message holds.
func ClaimAttachmentOps(refs []AttachmentRef, messageID, conversationID string, applied Cond) []DBOp {
	ops := make([]DBOp, 0, 3*len(refs))
	for _, r := range refs {
		ops = append(ops, Exec(
			`INSERT INTO attachment_claims (attachment_id, message_id, conversation_id)
			 SELECT ?, ?, ? WHERE `+applied.SQL,
			append([]interface{}{r.ID, messageID, conversationID}, applied.Args...)...,
		))
		if r.FileID != "" {
			ops = append(ops, claimFileOp(r.FileID, r.ID, messageID, "file", applied))
		}
		if r.ThumbnailFileID != "" {
			ops = append(ops, claimFileOp(r.ThumbnailFileID, r.ID, messageID, "thumbnail", applied))
		}
	}
	return ops
}

func claimFileOp(fileID, attachmentID, messageID, role string, applied Cond) DBOp {
	return Exec(
		`INSERT INTO attachment_files (file_id, attachment_id, message_id, role)
		 SELECT ?, ?, ?, ? WHERE `+applied.SQL,
		append([]interface{}{fileID, attachmentID, messageID, role}, applied.Args...)...,
	)
}
