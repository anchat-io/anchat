// message-create — handler for the `message.create` op.
//
// Wire: client encrypts the message locally, persists optimistically, then
// invokes this function with the ciphertext + metadata.
//
// ONE COMMIT, CONSTANT SIZE. It
// holds the message and what is derived from it — row, sender receipt,
// conversation bump, the attachment claims,
// the canonical conversation event — the send's record, and one owed row per
// copy the send must deliver elsewhere: a `message.new` on every accepted
// member's feed, and the push trigger. The copies are delivered after the
// commit in bounded chunks (oramahost/owed.go), by this run, by any later run
// of the same send, and by fanout-sweep — so a crash after the commit no
// longer loses a member's chat-list bump, and a retry never appends the
// message a second time.
//
// The commit's size does not grow with the group: the feed copies are ONE
// INSERT … SELECT over the conversation's members. A commit that held a row
// per recipient reached ~105 statements at 23 members and stopped completing
// (`db_transaction: host returned empty envelope`) while 3-member
// conversations committed in 85ms beside it; the chunked delivery that
// replaced it is now the owed rows' delivery, and nothing of it is a loop of
// statements in this commit.
//
//	Voters can be cross-region (90-167ms RTT), so each rqlite write
//	pays ~450ms for the Raft round-trip.
package main

import (
	"time"

	oh "anchat/serverless/oramahost"
)

// The most `encrypted_content` a message may carry, DERIVED
// (scripts/wire-sizes-codegen.mjs, facts in src/data/crypto/v2/wireSizes.json),
// the same number as MESSAGE_CIPHERTEXT_MAX_BYTES in
// src/shared/constants/messageLimits.ts.
//
// A direct message's content is the whole fan-out: one envelope per device of
// the recipient and per other device of the sender. A roster holds at most
// oh.WireMaxDevicesPerAccount devices (the chain rule refuses one more), so a
// payload carries at most 2 x that many envelopes, and the ceiling is that many
// envelopes of the largest message there is. tests/specs/message-limits.test.ts
// pins the envelope count and the arithmetic.
const maxCiphertextBytes = oh.MessageCiphertextMaxBytes

type request struct {
	MessageID         string `json:"message_id"`
	ConversationID    string `json:"conversation_id"`
	SenderID          string `json:"sender_id"`
	EncryptedContent  string `json:"encrypted_content"`
	ContentType       string `json:"content_type"` // TEXT | IMAGE | SYSTEM | ...
	ReplyToMessageID  string `json:"reply_to_message_id,omitempty"`
	Metadata          string `json:"metadata,omitempty"` // JSON string
	EncryptionVersion int    `json:"encryption_version"`
	SentAt            string `json:"sent_at"` // ISO-8601
	// The device that sealed this. Required; "" for an install
	// that has not provisioned yet. See oh.DeviceStanding.
	SenderDeviceID *string `json:"sender_device_id"`
	// This version's id: 128 random bits, hex, minted by
	// the sender and bound inside the body. Required.
	VersionID string `json:"version_id"`
}

// digested is the request as its record digests it: every field but the
// sending device, which the outbox stamps at each send (OutboxFlusher,
// DEVICE_SCOPED_OPS) — an install that provisions between two sends of one
// message names another device the second time, and that is the same send.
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
	if req.SenderDeviceID == nil {
		oh.AckError("VALIDATION_FAILED", "sender_device_id required (empty for an unprovisioned install)", false)
		return
	}
	if req.MessageID == "" || req.ConversationID == "" || req.SenderID == "" {
		oh.AckError("VALIDATION_FAILED", "message_id, conversation_id, sender_id required", false)
		return
	}
	if req.EncryptedContent == "" {
		oh.AckError("VALIDATION_FAILED", "encrypted_content required", false)
		return
	}
	if !oh.IsVersionID(req.VersionID) {
		oh.AckError("VALIDATION_FAILED", "version_id must be 32 lowercase hex digits", false)
		return
	}
	// Absolute ceiling on the ciphertext. NOT a tier gate: this function receives
	// encrypted bytes, so it cannot count characters, and a byte limit does not
	// stand in for one — 4000 Latin characters encrypt to FEWER bytes than 2000
	// emoji, so scaling this per tier would gate the wrong users. The per-tier
	// CHARACTER limit lives where the plaintext does, on the client
	// (src/shared/constants/messageLimits.ts).
	//
	// What this bounds is resources: stored rows, WS payload, per-recipient
	// fan-out and the receiver's render cost. Derived (see maxCiphertextBytes
	// above): at most 2 x oh.WireMaxDevicesPerAccount envelopes of the largest
	// message, so no honest message reaches it.
	//
	// retryable=false: a message too large now is too large forever, and the
	// outbox must fail it fast rather than loop on something that can never be
	// accepted.
	if len(req.EncryptedContent) > maxCiphertextBytes {
		oh.AckError("VALIDATION_FAILED", "message too large", false)
		return
	}
	if req.EncryptionVersion <= 0 {
		req.EncryptionVersion = 3
	}
	if req.ContentType == "" {
		req.ContentType = "TEXT"
	}
	// What a client may send. SYSTEM is the server's own
	// notices' (encryption_version 0, shown as the conversation's voice): one
	// from a client was stored, drawn as a notice, and pushed as a pin while
	// hidden. The kinds sendMessage writes, and no other.
	if !clientContentTypes[req.ContentType] {
		oh.AckError("VALIDATION_FAILED", "content_type must be TEXT, IMAGE, VIDEO, AUDIO or FILE", false)
		return
	}
	// Bounded, not only required: it is the position read cursors are kept at
	// (see oh.SentAtProblem). retryable=false — a malformed value stays
	// malformed, and a date past the lead is not one an honest clock produces.
	if problem := oh.SentAtProblem(req.SentAt, time.Now()); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
		return
	}
	// The attachment ids this message names, claimed for it in the commit that
	// stores it (migration 0108): the id is the sender's choice, and
	// one another message holds would let this message take that one's file.
	attachments, err := oh.AttachmentsIn(req.Metadata)
	if err != nil {
		oh.AckError("VALIDATION_FAILED", err.Error(), false)
		return
	}
	// A file's name is content: it rides in the sealed body.
	if problem := oh.AttachmentNameProblem(req.Metadata); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
		return
	}
	attachmentIDs := make([]string, len(attachments))
	for i, a := range attachments {
		attachmentIDs[i] = a.ID
	}
	// Who the message mentions: the sender's words, kept below only for who can
	// be mentioned here (oh.MentionableQuery).
	mentioned, mentions, err := oh.MentionsIn(req.Metadata)
	if err != nil {
		oh.AckError("VALIDATION_FAILED", err.Error(), false)
		return
	}

	// === ONE round-trip for ALL pre-commit reads ==========================
	// Per the Orama platform's own answer:
	// `DBTransaction` is local-leader for queries but runs each query as a
	// SEPARATE c.Query call sequentially — so 6 queries pay 6 round-trips
	// (~340ms each = ~2s just for reads). `DBQueryBatch` bundles them into
	// one batched POST to the rqlite leader → ONE round-trip total (~340ms).
	//
	// Reads packed: auth + participant + participants-list +
	// the device's standing + who holds the attachment ids. Per-op caps (10000
	// rows / 32 MiB aggregate / 10s batch deadline) are well clear of these.
	callerWallet := oh.GetCallerJwtSubject()
	if callerWallet == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	const (
		readIdxAuth         = 0
		readIdxParticipant  = 1
		readIdxParticipants = 2
		// The sending device's standing, bound to the caller's session
		// (oh.CallerDeviceQueries), from here to the end of its run. In the same batch — one round trip is the
		// whole point of this block.
		readIdxDeviceStanding = 3
	)
	readOps := []oh.DBOp{
		// The caller is the sender, and its signup finished.
		oh.OwnsFinishedIdentityQuery(req.SenderID, callerWallet),
		// An ACCEPTED, current member: a join request and an
		// invitation are rows with `left_at` NULL too, and a stranger who asked
		// to join a public group posted into it and pushed every member.
		oh.Query(
			`SELECT 1 AS c FROM conversation_participants
			 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
			   AND `+oh.AcceptedMemberSQL+` LIMIT 1`,
			req.ConversationID, req.SenderID,
		),
		oh.Query(
			`SELECT user_id FROM conversation_participants
			 WHERE conversation_id = ?
			   AND left_at IS NULL
			   AND (acceptance_status = 'ACCEPTED' OR acceptance_status IS NULL)`,
			req.ConversationID,
		),
	}
	standingOps := oh.CallerDeviceQueries(req.SenderID, *req.SenderDeviceID)
	readOps = append(readOps, standingOps...)
	// Who already holds the ids this message names — after the standing, which
	// is read as a run of its own.
	readIdxAttachmentClaims := len(readOps)
	readOps = append(readOps, oh.AttachmentClaimsQuery(attachmentIDs))
	// Whether this is a read-only room the sender may not post in
	// (oh.MayNotPostQuery): one more statement in the same round trip.
	readIdxMayNotPost := len(readOps)
	readOps = append(readOps, oh.MayNotPostQuery(req.ConversationID, req.SenderID))
	// Which of the mentioned can be mentioned: only when the message names any,
	// in the same round trip.
	readIdxMentionable := -1
	if mentions && len(mentioned) > 0 {
		readIdxMentionable = len(readOps)
		readOps = append(readOps, oh.MentionableQuery(req.ConversationID, mentioned))
	}
	readResult, err := oh.DBQueryBatch(readOps)
	if err != nil {
		oh.AckDBError("pre-batch reads failed", err)
		return
	}

	// Auth: caller's JWT wallet must own req.SenderID, an account that
	// finished signup.
	if !oh.AckUnlessFinishedOwner(readResult.Results[readIdxAuth]) {
		return
	}
	// Right after auth, before every gate: a message that landed and
	// is sent again is answered as it was — delivered, where it stands — even
	// by a sender removed from the conversation or a device removed from the
	// account since. Keyed on the id the sender chose, scoped to the sender:
	// the same id with another body is another request under that key
	// (CONFLICT), and an id another sender's message holds is refused by the
	// commit's own insert (CONFLICT `taken`). The record replaces the stored
	// row as the retry check: the row
	// answered a collision "delivered" with ANOTHER conversation's position,
	// and once a record aged out the old id went out again with this request's
	// content.
	w, done := oh.BeginWrite("message.create", req.SenderID, req.MessageID, req.digested())
	if done {
		return
	}
	// Membership: sender must be an active participant of the conversation.
	if len(readResult.Results[readIdxParticipant].Rows) == 0 {
		oh.AckError("AUTH_FORBIDDEN", "not a participant of this conversation", false)
		return
	}
	// And the DEVICE may write as this account — after the record check, which
	// answers a retry of a message that already landed: a phone removed
	// between the write and its ack must still hear it was delivered, not that
	// it failed. Not removed from the account (final), and registered (a new
	// phone's first send can race its own registration — retryable), and named
	// by the session it bound (devicesession.go). A removed phone that keeps
	// writing otherwise reaches every contact as a message nobody can open.
	if !oh.AckUnlessDeviceStands(oh.CallerDeviceStandingFrom(
		*req.SenderDeviceID,
		readResult.Results[readIdxDeviceStanding:readIdxDeviceStanding+len(standingOps)],
	)) {
		return
	}
	// A member, in a read-only room of a public group whose owner or admin
	// they are not: refused by its own code, never as a non-member
	// (oramahost/roomposting.go). After the membership check, so a non-member
	// is told that; after the device's standing, so a removed device is told
	// that; after the record check, so a message that landed before
	// the room closed is still answered delivered. A read that failed is said,
	// retryable — never taken for "open".
	if read := readResult.Results[readIdxMayNotPost]; read.Error != "" {
		oh.AckError("STORAGE_ERROR", "could not read who may post in this room", true)
		return
	} else if len(read.Rows) > 0 {
		oh.AckRoomReadOnly()
		return
	}
	// An attachment id another message holds is that message's: refused for
	// good, before anything is written. A retry of this message never
	// reaches here — its record answered it. A read that failed is not "nobody
	// holds them": said, and retried. The commit's own claim
	// refuses an id taken meanwhile (CONFLICT `taken`).
	if claimsRead := readResult.Results[readIdxAttachmentClaims]; claimsRead.Error != "" {
		oh.AckError("STORAGE_ERROR", "could not read who holds the attachment ids", true)
		return
	}
	if oh.HeldByAnother(readResult.Results[readIdxAttachmentClaims].Rows, req.MessageID) {
		oh.AckError("CONFLICT", "attachment id already in use", false)
		return
	}
	// MENTIONS ARE CUT TO WHO CAN BE MENTIONED HERE: current, accepted members
	// not hidden by Ghost Trail (oramahost/ghosttrail.go). The row and its event
	// carry the cut list, so the push (which reads the stored metadata), the
	// mentioned member's badge and every member's pill follow it; the sender's
	// own echo shows the mention did not take. A message is never refused for
	// it. A read that failed is said, retryable — never "keep them all".
	// Read before the commit, not in it: the event is built here, and what slips
	// through is a mention made in the one request while the member was visible.
	metadata := req.Metadata
	if readIdxMentionable >= 0 {
		read := readResult.Results[readIdxMentionable]
		if read.Error != "" {
			oh.AckError("STORAGE_ERROR", "could not read who can be mentioned", true)
			return
		}
		if metadata, err = oh.WithMentions(req.Metadata, oh.MentionableFrom(read.Rows)); err != nil {
			oh.AckError("VALIDATION_FAILED", err.Error(), false)
			return
		}
	}
	participants := make([]string, 0, len(readResult.Results[readIdxParticipants].Rows))
	for _, row := range readResult.Results[readIdxParticipants].Rows {
		if uid, ok := row["user_id"].(string); ok && uid != "" {
			participants = append(participants, uid)
		}
	}

	// No block is judged here. A person's block was a DM's rule,
	// and a DM has no server row: its messages travel as deposits
	// and the blocker's device drops what a blocked sender deposits. Group blocks are a separate concept, never enforced per message.

	// The message as the conversation's event carries it — the request's own
	// fields, every one of them fixed by the sender — with `server_seq` (the
	// row's version, which later edits and deletes move) and `created_seq`
	// (where the message stands in its conversation, which nothing moves —
	// migration 0067) set to the conversation seq inside the commit, on the
	// conversation's event and on every feed notice alike: a receiver that
	// learns of it from its feed (chat closed) holds the conversation's seq,
	// never its feed's (the cross-topic LWW contamination that silently dropped
	// later edits).
	convTopic := "conversation/" + req.ConversationID
	serverTimestamp := oh.NowMillis()
	message := map[string]interface{}{
		"message_id":                req.MessageID,
		"conversation_id":           req.ConversationID,
		"sender_id":                 req.SenderID,
		"encrypted_content":         req.EncryptedContent,
		"content_type":              req.ContentType,
		"reply_to_message_id":       nullIfEmpty(req.ReplyToMessageID),
		"is_forwarded":              false,
		"forwarded_from_message_id": nil,
		"metadata":                  nullIfEmpty(metadata),
		"encryption_version":        req.EncryptionVersion,
		"sent_at":                   req.SentAt,
		"edited_at":                 nil,
		"deleted_at":                nil,
		"is_edited":                 false,
		"server_timestamp":          serverTimestamp,
		// The version a receiver acknowledges (migration 0110) and checks the
		// body against: the sender's own id for it.
		"version_id": req.VersionID,
	}
	ids := map[string]string{
		"message_id":      req.MessageID,
		"conversation_id": req.ConversationID,
		"sender_id":       req.SenderID,
	}
	const seqs = oh.StampServerSeq | oh.StampCreatedSeq

	// Every statement of the change carries `applied`: a refused send writes
	// its record and nothing else. (A DM request's "no message before the
	// accept" rule, lives on the device: the request is
	// a deposit.)
	applied := w.Applied()

	// The row is a plain INSERT on the id the sender chose: an id another
	// message holds fails the commit, answered CONFLICT `taken`, and nothing of
	// this request is written — never an insert that does nothing followed by
	// events announcing another message's id with this one's content.
	change := []oh.DBOp{
		oh.Exec(
			// `sealed_by_device_id` and `created_ms` (migration 0115): who sealed
			// this version, and when the message was made — what a retry request
			// is routed and entitled by. Never served to members.
			`INSERT INTO messages (
				message_id, conversation_id, sender_id, encrypted_content,
				content_type, reply_to_message_id, metadata, encryption_version,
				sent_at, server_seq, created_seq, server_timestamp, client_status,
				version_id, sealed_by_device_id, created_ms
			) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, `+oh.SeqRefSQL()+`, `+oh.SeqRefSQL()+`,
			         (unixepoch('now') * 1000), 'SENT', ?, ?, (unixepoch('now') * 1000)
			  WHERE `+applied.SQL,
			append([]interface{}{
				req.MessageID, req.ConversationID, req.SenderID, req.EncryptedContent,
				req.ContentType, nullIfEmpty(req.ReplyToMessageID), nullIfEmpty(metadata),
				req.EncryptionVersion, req.SentAt, convTopic, convTopic,
				req.VersionID, *req.SenderDeviceID,
			}, applied.Args...)...,
		),
		oh.Exec(
			`UPDATE conversations
			 SET last_message_at = ?, updated_at = ?, last_seq = `+oh.SeqRefSQL()+`
			 WHERE conversation_id = ? AND `+applied.SQL,
			append([]interface{}{req.SentAt, req.SentAt, convTopic, req.ConversationID}, applied.Args...)...,
		),
		oh.Exec(
			`INSERT INTO message_receipts
			   (receipt_id, message_id, conversation_id, user_id, status, timestamp)
			 SELECT ?, ?, ?, ?, 'SENT', ? WHERE `+applied.SQL+`
			 ON CONFLICT(message_id, user_id, status) DO NOTHING`,
			append([]interface{}{
				req.MessageID + ":" + req.SenderID + ":sent",
				req.MessageID, req.ConversationID, req.SenderID, req.SentAt,
			}, applied.Args...)...,
		),
	}
	// The attachment ids, claimed in the commit that stores the message: a
	// claim another message's commit took since the read above fails this
	// one, and is answered as the read would have answered it.
	claimsFrom := len(change)
	change = append(change, oh.ClaimAttachmentOps(attachments, req.MessageID, req.ConversationID, applied)...)
	// No file of them is an avatar, by shape since migration 0309:
	// an attachment names stored file ids (oh.AttachmentsIn), an avatar a
	// content id.

	// What the send owes elsewhere. Every accepted member's feed:
	// the chat list learns of the message and a member with the chat closed or
	// logged out catches it up — the same members the conversation's own copy
	// is for: no invitee still pending, no one who left. Selected in the commit, so
	// it is the conversation's members as the message lands. The sender's own
	// feed among them, for their other devices.
	//
	// A NOTICE, NOT THE MESSAGE: the ids, the version, where it
	// stands and the conversation's crypto model, built from the row this commit
	// wrote. The body stays on the conversation's own event and in the row; a
	// device takes it from the conversation's history (an archive: the only kind
	// of group the server holds, migration 0212) — once, never again
	// from its feed.
	feeds := oh.AcceptedFeeds(req.ConversationID)
	owe := w.OweRows(convTopic, oh.Copy{
		Kind: oh.CopyEvent, EventType: "message.notice", IDs: ids, Stamp: seqs,
	}, oh.RowData{
		Topic: `f.topic`,
		JSON:  oh.MessageNoticeJSON("m", "c"),
		From: `FROM (` + feeds.SQL + `) f
		       JOIN messages m ON m.message_id = ?
		       JOIN conversations c ON c.conversation_id = m.conversation_id`,
		Args: append(append([]interface{}{}, feeds.Args...), req.MessageID),
	})
	// And the push trigger: message-push-handler consumes the wake published on
	// `messages:new` as it is, and reads nothing of that topic's log — so it is
	// published once, never appended. Built from the row the commit wrote: the
	// wake says where the message stands.
	owe = append(owe, w.OweRows(convTopic, oh.Copy{Kind: oh.CopyPublish, EventType: "message.new"}, oh.RowData{
		Topic: `'` + pushTopic + `'`,
		JSON:  pushWakeJSON("m"),
		From:  `FROM messages m WHERE m.message_id = ?`,
		Args:  []interface{}{req.MessageID},
	})...)

	// The answer is built by the commit from the row it wrote: `server_seq`
	// and `created_seq` are the seq the commit stamped on it — what the
	// outbox settles the bubble with (markSent) — never the conversation's
	// counter read after the commit, which by then may be another message's.
	// `recipients` is the accepted members as read before the commit, so how
	// close a conversation is to a host limit stays observable before it stops
	// working.
	//
	// The guard: the sender an accepted, current member, judged here too: the read above names the common refusal; a removal
	// landing between it and this commit is refused here, by its own name.
	// And the room's posting rule: a room switched to read-only, or the sender
	// demoted, between the read and this commit is refused ROOM_READ_ONLY.
	w.Commit(oh.Write{
		Home: convTopic,
		Guard: oh.AndCond(oh.MemberStands(req.ConversationID, req.SenderID),
			oh.MayPostStands(req.ConversationID, req.SenderID)),
		Change: change,
		Event:  w.Event(convTopic, "message.new", message, ids, seqs),
		Owe:    owe,
		Taken: func(at int) bool {
			if at < claimsFrom {
				return false // the message's own id: another message's (CONFLICT `taken`)
			}
			// An attachment id, or a file one names, another message holds.
			oh.AckError("CONFLICT", "attachment id already in use", false)
			return true
		},
	}, oh.AnswerFrom(`(SELECT `+answerJSON("m")+` FROM messages m WHERE m.message_id = ?)`,
		serverTimestamp, len(participants), req.MessageID),
		oh.MemberWriteRefusal(req.ConversationID, req.SenderID,
			oh.PostingRefusal(req.ConversationID, req.SenderID, oh.Refused("AUTH_FORBIDDEN", oh.ReasonNotAParticipant))))
}

// clientContentTypes are the kinds of message a client sends (sendMessage.ts).
var clientContentTypes = map[string]bool{"TEXT": true, "IMAGE": true, "VIDEO": true, "AUDIO": true, "FILE": true}

func nullIfEmpty(s string) interface{} {
	if s == "" {
		return nil
	}
	return s
}
