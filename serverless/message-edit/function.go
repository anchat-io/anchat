// message-edit — handler for the `message.edit` op.
//
// Replaces encrypted_content + metadata on an existing message owned by the
// caller. Bumps an edit nonce so concurrent edits across devices LWW correctly
// (server_seq is the tiebreaker).
//
// One commit: the new version, the
// devices it is owed to, its event, its record and a copy owed to the feed of
// every member entitled to the message — delivered after the commit, by this
// run, by any later run of the same edit, and by fanout-sweep. The feed copies
// used to be appended after the commit with nothing recording them, so those
// a crash lost were never sent.
//
// Taken only from a device that knew the last edit of this message (oramahost/decisions.go). The author edits from any of their
// devices, and the server keeps whichever commits later: an edit queued on a
// phone that was offline while another device edited the message again would
// put the older text back. It is refused `stale_write` instead, and the
// message keeps the later edit on every device. A message deleted since is
// still told as deleted first: that answer is final.
//
// And only by an accepted, current member, judged in the
// commit: the author's ownership of a message outlives their membership, and a
// sender removed from a group went on rewriting what the others read. (A DM's
// edit never reaches the server: it is a deposit.)
package main

import (
	"encoding/json"
	"time"

	oh "anchat/serverless/oramahost"
)

type request struct {
	MessageID        string `json:"message_id"`
	ConversationID   string `json:"conversation_id"`
	EditNonce        string `json:"edit_nonce"`
	EncryptedContent string `json:"encrypted_content"`
	// Absent is "unchanged", which is what the app sends (an edit changes the
	// text). It used to be read as "none": every edit wrote NULL, the edit's
	// event carried it, and every receiver dropped the message's reply,
	// mentions and attachment descriptors with it. Present replaces it.
	Metadata          *string `json:"metadata"`
	EncryptionVersion int     `json:"encryption_version"`
	EditedAt          string  `json:"edited_at"`
	SenderDeviceID    *string `json:"sender_device_id"`
	// How far the deciding device had read the conversation topic when the
	// user decided: a pointer, because 0 ("had read nothing") is
	// an answer and absent is not. Fixed when the edit was queued, so it is
	// part of the digest: every send of one edit carries the same.
	BaseSeq *uint64 `json:"base_seq"`
}

// digested is the request as its record digests it: every field but the
// sending device, which the outbox stamps at each send (OutboxFlusher,
// DEVICE_SCOPED_OPS) — an install that provisions between two sends of one
// edit names another device the second time, and that is the same edit.
func (r request) digested() request {
	r.SenderDeviceID = nil
	return r
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.MessageID == "" || req.ConversationID == "" {
		oh.AckError("VALIDATION_FAILED", "message_id and conversation_id required", false)
		return
	}
	if req.EncryptedContent == "" {
		oh.AckError("VALIDATION_FAILED", "encrypted_content required", false)
		return
	}
	// The same ceiling as a send's (message-create): an edit is a new version
	// of the same body, fanned out the same way.
	if len(req.EncryptedContent) > oh.MessageCiphertextMaxBytes {
		oh.AckError("VALIDATION_FAILED", "message too large", false)
		return
	}
	// Stored and shown to every member as the edit's time: the layout the
	// client stamps, minutes ahead at most (oh.StampProblem).
	if problem := oh.StampProblem("edited_at", req.EditedAt, time.Now()); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
		return
	}
	// The nonce is the edit's VERSION: "" is the body the message was
	// created with, so an edit without one would share its version, and a late
	// acknowledgement of the original would take the edit off the queue.
	// And it is the id the body is bound to: random, 32 hex — never a
	// clock, which two edits can share.
	if !oh.IsVersionID(req.EditNonce) {
		oh.AckError("VALIDATION_FAILED", "edit_nonce must be a version id (32 lowercase hex digits)", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	// The device that sealed this must be named; "" for an
	// unprovisioned install. Checked below, after the record check.
	if req.SenderDeviceID == nil {
		oh.AckError("VALIDATION_FAILED", "sender_device_id required (empty for an unprovisioned install)", false)
		return
	}

	// Right after auth, before the gates that may move between runs —
	// ownership, the device: an edit that landed and is sent again is
	// answered as it was, even from a device removed since or of a message
	// deleted since. Keyed on the message and the edit's own version: the same
	// version with another body is another request under that key (CONFLICT).
	w, done := oh.BeginWrite("message.edit", caller, oh.RequestKey(req.MessageID, req.EditNonce), req.digested())
	if done {
		return
	}

	// Verify caller owns the message — and, in the same read, whether this is
	// a read-only room the caller is a member of and may not post in
	// (oramahost/roomposting.go). Only a member: one who is not is refused by
	// the commit as not a participant, by its own name, never as read-only.
	member := oh.MemberStands(req.ConversationID, caller)
	mayPost := oh.MayPostStands(req.ConversationID, caller)
	var owner []struct {
		SenderID string `json:"sender_id"`
		ReadOnly int    `json:"read_only"`
	}
	ownerArgs := append(append([]interface{}{}, member.Args...), mayPost.Args...)
	if !oh.DBQueryInto(
		`SELECT sender_id, CASE WHEN (`+member.SQL+`) AND NOT (`+mayPost.SQL+`) THEN 1 ELSE 0 END AS read_only
		 FROM messages WHERE message_id = ? AND conversation_id = ? LIMIT 1`,
		append(ownerArgs, req.MessageID, req.ConversationID),
		&owner,
	) || len(owner) == 0 {
		oh.AckError("NOT_FOUND", "message not found", false)
		return
	}
	if owner[0].SenderID != caller {
		oh.AckError("AUTH_FORBIDDEN", "only the sender can edit", false)
		return
	}

	// The device may write as this account (oh.RequireActiveDevice) — after
	// the record check, so a retry of an edit that already landed is still
	// answered as delivered even if the device was removed in between.
	if !oh.RequireActiveDevice(caller, *req.SenderDeviceID) {
		return
	}
	// An edit is new text: in a read-only room it is the owner's and admins'
	// alone, as a send is. Deleting one's own message stays open. After the
	// device's standing, so a removed device is told that.
	if owner[0].ReadOnly == 1 {
		oh.AckRoomReadOnly()
		return
	}

	// An edit may name only the attachments this message already holds
	// (migration 0108). The ids are claimed when the message is
	// stored; one named here that it does not hold — another message's, or
	// none's — would let an edit take a file that is not this message's.
	metadata := ""
	if req.Metadata != nil {
		metadata = *req.Metadata
	}
	attachmentIDs, err := oh.AttachmentIDsIn(metadata)
	if err != nil {
		oh.AckError("VALIDATION_FAILED", err.Error(), false)
		return
	}
	// A file's name is content: it rides in the sealed body.
	if problem := oh.AttachmentNameProblem(metadata); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
		return
	}
	if len(attachmentIDs) > 0 {
		held, err := oh.DBQueryBatch([]oh.DBOp{oh.AttachmentClaimsQuery(attachmentIDs)})
		if err != nil {
			oh.AckDBError("could not read the attachments this message holds", err)
			return
		}
		if len(held.Results) != 1 || held.Results[0].Error != "" {
			oh.AckError("STORAGE_ERROR", "could not read the attachments this message holds", true)
			return
		}
		rows := held.Results[0].Rows
		if oh.HeldByAnother(rows, req.MessageID) || len(oh.UnclaimedOf(attachmentIDs, rows)) > 0 {
			oh.AckError("CONFLICT", "an edit may name only the attachments its message holds", false)
			return
		}
	}

	// MENTIONS ARE CUT TO WHO CAN BE MENTIONED HERE, as a send's are
	// (message-create): an edit that names mentions keeps only the current,
	// accepted members not hidden by Ghost Trail. The row carries the cut list
	// and the edit's event is built from the row. A read that failed is said,
	// retryable — never "keep them all". An edit that leaves the metadata
	// unchanged (absent) changes no mention.
	if req.Metadata != nil {
		mentioned, mentions, err := oh.MentionsIn(metadata)
		if err != nil {
			oh.AckError("VALIDATION_FAILED", err.Error(), false)
			return
		}
		if mentions && len(mentioned) > 0 {
			kept, ok := oh.MentionableAmong(req.ConversationID, mentioned)
			if !ok {
				oh.AckError("STORAGE_ERROR", "could not read who can be mentioned", true)
				return
			}
			if metadata, err = oh.WithMentions(metadata, kept); err != nil {
				oh.AckError("VALIDATION_FAILED", err.Error(), false)
				return
			}
		}
	}

	// Who is told of this, asked BEFORE anything is written: it reads only
	// membership, which this change does not move, and a failure refuses the
	// whole change retryably.
	members, ok := oh.AcceptedMembers(req.ConversationID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read who is told of this edit", true)
		return
	}
	feeds, _ := json.Marshal(members)

	// ONE COMMIT, AT THE CONVERSATION'S NEXT SEQ: the row
	// as a new version, its event and its
	// copies — whichever of two edits commits later is later, in seq and in
	// content alike. GUARDED on the message not being deleted, read once when
	// the commit starts: an edit of a message deleted since writes its refusal
	// and nothing else — never a body back onto a deleted row, nor an event
	// announcing it.
	topic := "conversation/" + req.ConversationID
	// The value is the message's body; its version is the edit's seq on the
	// conversation topic, which the device's base is read on.
	d, ok := oh.Decide(caller, topic, "message-edit", req.MessageID, nil, req.BaseSeq)
	if !ok {
		return
	}
	stands := oh.Cond{SQL: notDeleted, Args: []interface{}{req.MessageID, req.ConversationID}}
	// The author is an accepted, current member, and may post here (a room
	// switched to read-only, or the author demoted, since the read above):
	// judged here, in the commit, and each refused by name.
	applied := w.Applied()
	set := `encrypted_content = ?, `
	writeArgs := []interface{}{req.EncryptedContent}
	if req.Metadata != nil {
		// Replaced only when the edit sends it: absent is "unchanged".
		set = `encrypted_content = ?, metadata = ?, `
		writeArgs = append(writeArgs, nullIfEmpty(metadata))
	}
	writeArgs = append(writeArgs, req.EditedAt, req.EditNonce, *req.SenderDeviceID, topic,
		req.MessageID, req.ConversationID)
	writeArgs = append(writeArgs, applied.Args...)
	// The new body as a new VERSION (`version_id`, `sealed_by_device_id`), at
	// the commit's seq.
	change := []oh.DBOp{oh.Exec(
		`UPDATE messages
		 SET `+set+`edited_at = ?, version_id = ?, sealed_by_device_id = ?,
		     server_seq = `+oh.SeqRefSQL()+`, server_timestamp = (unixepoch('now') * 1000)
		 WHERE message_id = ? AND conversation_id = ? AND `+applied.SQL,
		writeArgs...,
	)}
	// This edit as the last decision on the message's body.
	change = append(change, d.Record(w))

	ids := map[string]string{
		"message_id":      req.MessageID,
		"conversation_id": req.ConversationID,
	}
	// The edit announced with the row as this commit wrote it — every field
	// the edit does not change, with the edit's own — and its `server_seq` the
	// commit's. Read before the commit it carried what the commit overwrote;
	// read after it, another commit's state.
	row := `FROM messages m WHERE m.message_id = ? AND m.conversation_id = ?`
	rowArgs := []interface{}{req.MessageID, req.ConversationID}

	// Feed copies: a recipient with the chat closed or logged out
	// learns of the edit from their feed. To every accepted member (a public
	// group promises its whole history to all of them). Owed in this commit, so a crash after
	// it loses none of them; each carries the conversation's seq as the
	// message's version. A NOTICE, NOT THE ROW: the new version's
	// ids and the crypto model; the body is taken from the conversation's
	// history, never from the feed.
	w.Commit(oh.Write{
		Home:   topic,
		Guard:  d.Within(oh.AndCond(oh.AndCond(member, mayPost), stands)),
		Change: change,
		Event:  w.EventFrom(topic, "message.edited", oh.MessageJSON("m"), row, rowArgs, ids, oh.StampServerSeq),
		Owe: w.OweRows(topic, oh.Copy{Kind: oh.CopyEvent, EventType: "message.edit-notice", IDs: ids, Stamp: oh.StampServerSeq},
			oh.RowData{
				Topic: `'user/' || f.value || '/feed'`,
				JSON:  oh.MessageEditNoticeJSON("m", "c"),
				From: `FROM messages m JOIN conversations c ON c.conversation_id = m.conversation_id
				       JOIN json_each(?) f WHERE m.message_id = ? AND m.conversation_id = ?`,
				Args: []interface{}{string(feeds), req.MessageID, req.ConversationID},
			}),
	}, oh.Done(map[string]interface{}{
		"message_id": req.MessageID,
		"edited_at":  req.EditedAt,
	}), oh.MemberWriteRefusal(req.ConversationID, caller, oh.PostingRefusal(req.ConversationID, caller,
		d.RefusalOr(stands, oh.Refused("CONFLICT", reasonDeleted)))))
}

// notDeleted is the edit's guard: the message stands, not deleted. Args: the
// message and its conversation.
const notDeleted = `EXISTS (SELECT 1 FROM messages
                     WHERE message_id = ? AND conversation_id = ? AND deleted_at IS NULL)`

// reasonDeleted: the message was deleted before the edit committed — refused
// for good, the same answer to every send of it.
const reasonDeleted = "message_deleted"

func nullIfEmpty(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}
