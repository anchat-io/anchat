// attachment-upload-meta — handler for `attachment.upload-meta`. Records
// attachment metadata (stored file id, mime, size) for a public group's message
// after the client has uploaded the sealed file (/v1/storage/files, migration
// 0309). The encryption key is NOT sent
// here — it travels inside the encrypted message body so non-participants
// can never reach it.
//
// One commit per attachment id, however often it is sent: the
// claim, the attachment row, its event and its record land together, and an
// id another message holds fails the commit — refused CONFLICT taken.
//
// AN ATTACHMENT IS STORED ONLY UNDER ITS RESERVATION. The tier's cap
// and the quota were judged before its upload, by `attachment.reserve`
// (migration 0177). This commit requires that reservation — the caller's, live,
// for this sealed size — as its guard, stores the attachment's row and
// consumes the reservation in the same commit. Each way the guard fails is
// refused by its own name, final: `reservation_missing`, `reservation_expired`,
// `size_differs_from_reservation`.
//
// THE STORED FILES ARE MEASURED (finding F-000004): before the
// commit the host's `storage_file_stat` must answer the file complete and
// exactly `sealed_bytes` — refused VALIDATION_FAILED `stored_size_differs` or
// CONFLICT `file_not_stored`, final; STORAGE_ERROR, retryable, for a file not
// seen yet, not completed yet, or a stat that failed — and the thumbnail its
// message claimed is measured too: its stored size is the row's `thumbnail_size`
// (migration 0273), counted in the sender's storage with the file
// (oh.SumStorageUsedBytes), and one larger than a thumbnail at its cap, sealed
// (oh.ThumbnailMaxSealedBytes, wireSizes.json `thumbnailMaxBytes`), is refused
// VALIDATION_FAILED `stored_too_large`, final. Never the client's word for either.
//
// WHAT IS ANNOUNCED IS HELD TO ITS SHAPE: `attachment_type` is one of
// IMAGE, VIDEO, AUDIO, FILE — none is refused, every build sends it — and a
// `mime_type`, when sent, is at most 127 bytes of printable ASCII in the
// `type/subtype` shape. Both reach every member in `attachment.uploaded`.
//
// WHAT THE SERVER HOLDS OF A FILE is what protocol lists as plaintext
// metadata: its stored file id, size, mime type and kind. Never its name, which the sealed body carries. The size is the stored
// object's, padded (ANCHFILE v2): `sealed_bytes` in the
// request, `file_size` on the row, and the `size_bytes` the event has always
// carried — never the plaintext size, which the server is no longer told.
//
// A MEMBER'S, JUDGED IN THE COMMIT: the caller is an
// accepted, current participant — in the guard, with the reservation, each
// refused by its name.
package main

import (
	"strings"

	oh "anchat/serverless/oramahost"
)

type request struct {
	AttachmentID   string `json:"attachment_id"`
	AttachmentType string `json:"attachment_type"`
	MessageID      string `json:"message_id"`
	ConversationID string `json:"conversation_id"`
	FileID         string `json:"file_id"`
	// The thumbnail's own file (a video's), when it has one — otherwise known
	// only inside the encrypted message.
	ThumbnailFileID string `json:"thumbnail_file_id,omitempty"`
	MimeType        string `json:"mime_type"`
	SealedBytes     int64  `json:"sealed_bytes"`
	// No file name: what the person called the file is the
	// message's content, carried inside its sealed body (`attachment_keys`)
	// with the file's key, never here. An older build's `original_name` is not
	// read, so it is neither stored nor announced.
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.AttachmentID == "" || req.MessageID == "" || req.ConversationID == "" ||
		req.FileID == "" {
		oh.AckError("VALIDATION_FAILED",
			"attachment_id, message_id, conversation_id, file_id required",
			false)
		return
	}
	// The file id is the client's word, and a clear of this row deletes it:
	// only a file id's shape, never a value that reshapes the delete's URL.
	// The size is counted against the caller's quota: one that is not the size
	// of a padded sealed file (zero, negative, the plaintext's) would count
	// nothing, count back what others used, or say what padding hides.
	if _, ok := oh.PaddedOfSealed(req.SealedBytes); !ok {
		oh.AckErrorWithDetails("VALIDATION_FAILED", "sealed_bytes is not the size of a padded sealed file", false,
			map[string]interface{}{"reason": "sealed_size_not_padded"})
		return
	}
	if !oh.ValidFileID(req.FileID) {
		oh.AckError("VALIDATION_FAILED", "file_id is not a stored file id", false)
		return
	}
	if req.ThumbnailFileID != "" && !oh.ValidFileID(req.ThumbnailFileID) {
		oh.AckError("VALIDATION_FAILED", "thumbnail_file_id is not a stored file id", false)
		return
	}
	// The id is the sender's choice and becomes a claim no one deletes: held to
	// the bound message-create holds every id to (oh.AttachmentIDsIn).
	if len(req.AttachmentID) > oh.MaxAttachmentIDLength {
		oh.AckError("VALIDATION_FAILED", "an attachment id is at most 64 characters", false)
		return
	}
	// The kind and the mime type reach every member as they are stored: a kind of the four, and a mime type of its shape or none.
	if !attachmentTypes[req.AttachmentType] {
		oh.AckReason("VALIDATION_FAILED", reasonAttachmentType, false, nil)
		return
	}
	if req.MimeType != "" && !validMimeType(req.MimeType) {
		oh.AckReason("VALIDATION_FAILED", reasonMimeType, false, nil)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Right after auth, before every gate: the quota gate below
	// counts this attachment's own size once it is stored, so a retry of one
	// that landed near the quota was refused TIER_GATE. A request made already
	// is answered as it was. Its key is the attachment id the client chose,
	// scoped to the caller, so it never answers for another sender's use of
	// the same id.
	w, done := oh.BeginWrite("attachment.upload-meta", caller, req.AttachmentID, req)
	if done {
		return
	}
	// Caller must be a participant of the conversation hosting the message —
	// read here to refuse before the reads below; the commit's guard holds it
	// again. (A DM's file is claimed with `attachment.claim`, spec
	// A DM has no server conversation to be a member of.)
	if !oh.IsParticipant(req.ConversationID, caller) {
		oh.AckReason("AUTH_FORBIDDEN", oh.ReasonNotAParticipant, false, nil)
		return
	}
	// And must be the sender of the parent message, which must be in the
	// conversation the call names: an attachment announced on one conversation
	// for a message of another is a way to reach receivers out of order.
	var msg []struct {
		SenderID       string `json:"sender_id"`
		ConversationID string `json:"conversation_id"`
	}
	if err := oh.DBQueryV2(
		`SELECT sender_id, conversation_id FROM messages WHERE message_id = ? LIMIT 1`,
		[]interface{}{req.MessageID},
		&msg,
	); err != nil {
		oh.AckDBError("could not read the parent message", err)
		return
	}
	if len(msg) == 0 {
		oh.AckError("NOT_FOUND", "parent message not found", false)
		return
	}
	if msg[0].ConversationID != req.ConversationID {
		oh.AckError("AUTH_FORBIDDEN", "the message is not in this conversation", false)
		return
	}
	if msg[0].SenderID != caller {
		oh.AckError("AUTH_FORBIDDEN",
			"only the message sender can attach metadata", false)
		return
	}

	// The files are the ones its message claimed: message
	// create claims every file an attachment names, in the commit that stores
	// the message, for that message alone. A registration naming another file
	// — one another account's message named — is refused, so no account can
	// register, hold pinned or release a file it did not send. The thumbnail's
	// is the claimed one whatever the request says, and must match it when
	// said.
	var files []struct {
		FileID    string `json:"file_id"`
		MessageID string `json:"message_id"`
		Role      string `json:"role"`
	}
	if err := oh.DBQueryV2(
		`SELECT file_id, message_id, role FROM attachment_files WHERE attachment_id = ?`,
		[]interface{}{req.AttachmentID}, &files,
	); err != nil {
		oh.AckDBError("could not read the attachment's files", err)
		return
	}
	thumbnailFileID, ok := claimedFiles(files, req.MessageID, req.FileID, req.ThumbnailFileID)
	if !ok {
		oh.AckError("AUTH_FORBIDDEN", "the files are not the ones this message claimed", false)
		return
	}

	attachmentType := req.AttachmentType
	home := "conversation/" + req.ConversationID

	// The stored objects, measured: the file exactly its reservation,
	// the claimed thumbnail by what is stored. After the record (a registration
	// that landed is answered from it), before the commit.
	if !oh.AckStoredFileSizeIs(req.FileID, req.SealedBytes, "file") {
		return
	}
	var thumbnailSize interface{}
	if thumbnailFileID != "" {
		size, ok := oh.AckStoredFile(thumbnailFileID, "thumbnail")
		if !ok {
			return
		}
		// Bounded: the thumbnail has no reservation, so its
		// cap is the one the client encodes under, sealed. Past it is no
		// thumbnail any build makes: refused, final, nothing written.
		// MUTATION: no bound — a member pins any object as "a thumbnail",
		// counted only after it is stored.
		if size > oh.ThumbnailMaxSealedBytes() {
			oh.AckReason("VALIDATION_FAILED", oh.ReasonStoredTooLarge, false,
				map[string]interface{}{"object": "thumbnail"})
			return
		}
		thumbnailSize = size
	}

	// One commit, its change two plain inserts, so an id someone else
	// holds fails the whole write at the change and Commit refuses it CONFLICT
	// taken — nothing claimed, stored or announced. It used to claim the id in
	// a write of its own before the commit, and store the row with INSERT OR
	// IGNORE whose ignore it never checked: the event went out for a row that
	// was never written.
	//
	// The claim: the id belongs to the message that holds it (migration 0108). `message-create` claims every id a message names in the
	// commit that stores it, so the claim is normally there already, this
	// message's own, and nothing is inserted; one no message has claimed — a
	// message stored before the claims existed — is claimed here for this one;
	// one another message holds breaks the claims' key. Not
	// oh.ClaimAttachmentOps: its insert is unconditional, and would refuse the
	// message its own claim.
	//
	// The row: file_id + pinned_at drive the file's lifecycle (retention,
	// deletion, quota) on this single table — migration 0014, file ids since
	// 0309. The file id is kept in encrypted_file_url too, the descriptor's
	// field; pinned_at is the server-epoch-ms age anchor.
	// The reservation the upload was granted: the caller's, live,
	// for this sealed size. Read in the commit, as its guard.
	now := oh.NowMillis()
	reserved := oh.Cond{SQL: `EXISTS (SELECT 1 FROM attachment_reservations
	                         WHERE attachment_id = ? AND user_id = ? AND sealed_bytes = ? AND expires_at > ?)`,
		Args: []interface{}{req.AttachmentID, caller, req.SealedBytes, now}}
	// NOT ANOTHER'S CLAIMED FILE. A file a DM or a private
	// group carries is its uploader's claim (`file_claims`, attachment.claim),
	// and attachment.claim refuses a file a group message named; this is the
	// other direction. A member who received Alice's file names its id in a
	// message of a public group of their own: registered here, it would be
	// minted fetch caps for that group and unpinned by their clearing, under
	// Alice's standing claim. Nor a file being let go — a claim released, or a
	// file queued for erasure: registered between its release and its erase, it
	// would keep the file Alice deleted for everyone on the network, fetchable
	// in that group. Read in the commit, with the reservation.
	unclaimed := oh.Cond{SQL: `NOT ` + claimedFileSQL,
		Args: []interface{}{req.FileID, thumbnailFileID, req.FileID, thumbnailFileID}}
	// NOT ON A DELETED MESSAGE. A delete queues the files its message
	// named and releases its rows; a registration that lands after it (an upload
	// sent from a phone that was offline) would pin a file of a message nobody can
	// see again, counted in the quota and never erased. Read in the commit.
	// MUTATION: not read — the file of a deleted message stays on the network.
	parentStands := oh.Cond{SQL: `NOT EXISTS (SELECT 1 FROM messages WHERE message_id = ? AND deleted_at IS NOT NULL)`,
		Args: []interface{}{req.MessageID}}
	guard := oh.AndCond(oh.MemberStands(req.ConversationID, caller),
		oh.AndCond(parentStands, oh.AndCond(reserved, unclaimed)))
	reservationRefused := oh.RefusedFrom(`CASE
	    WHEN EXISTS (SELECT 1 FROM messages WHERE message_id = ? AND deleted_at IS NOT NULL)
	      THEN `+oh.RefusalSQL("CONFLICT", reasonMessageDeleted)+`
	    WHEN NOT EXISTS (SELECT 1 FROM attachment_reservations WHERE attachment_id = ? AND user_id = ?)
	      THEN `+oh.RefusalSQL("CONFLICT", "reservation_missing")+`
	    WHEN EXISTS (SELECT 1 FROM attachment_reservations
	                  WHERE attachment_id = ? AND user_id = ? AND expires_at <= ?)
	      THEN `+oh.RefusalSQL("CONFLICT", "reservation_expired")+`
	    WHEN `+claimedFileSQL+`
	      THEN `+oh.RefusalSQL("CONFLICT", reasonFileClaimed)+`
	    ELSE `+oh.RefusalSQL("VALIDATION_FAILED", "size_differs_from_reservation")+` END`,
		req.MessageID, req.AttachmentID, caller, req.AttachmentID, caller, now, req.FileID, thumbnailFileID, req.FileID, thumbnailFileID)
	refused := oh.MemberWriteRefusal(req.ConversationID, caller, reservationRefused)
	applied := w.Applied()
	w.Commit(oh.Write{
		Home:  home,
		Guard: guard,
		Change: []oh.DBOp{
			oh.Exec(
				`INSERT INTO attachment_claims (attachment_id, message_id, conversation_id)
				 SELECT ?, ?, ?
				 WHERE NOT EXISTS (SELECT 1 FROM attachment_claims WHERE attachment_id = ? AND message_id = ?)
				   AND `+applied.SQL,
				append([]interface{}{req.AttachmentID, req.MessageID, req.ConversationID, req.AttachmentID, req.MessageID},
					applied.Args...)...,
			),
			oh.Exec(
				`INSERT INTO message_attachments
				    (attachment_id, message_id, attachment_type,
				     encrypted_file_url, file_size, mime_type, uploaded_at, file_id, pinned_at, thumbnail_file_id,
				     thumbnail_size)
				 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULLIF(?, ''), ?
				  WHERE `+applied.SQL,
				append([]interface{}{
					req.AttachmentID,
					req.MessageID,
					attachmentType,
					req.FileID,
					req.SealedBytes,
					req.MimeType,
					oh.NowIso(),
					req.FileID,
					now,
					thumbnailFileID,
					thumbnailSize,
				}, applied.Args...)...,
			),
			// Consumed in the commit that binds its file: the attachment's row
			// now counts in the quota, and the reservation no longer does.
			oh.Exec(`DELETE FROM attachment_reservations WHERE attachment_id = ? AND user_id = ? AND `+applied.SQL,
				append([]interface{}{req.AttachmentID, caller}, applied.Args...)...),
		},
		// The row as the commit stored it, with where its message was created
		// (the join floor that read it left the server with the private groups). Everything
		// catch-up replay needs: an event without message_id hits NOT NULL on
		// message_attachments.message_id at the receiver and rolls back the whole conversation's
		// catch-up batch. Its server_seq is the commit's.
		Event: w.EventFrom(home, "attachment.uploaded", attachmentJSON("a", "m"),
			`FROM message_attachments a JOIN messages m ON m.message_id = a.message_id
			 WHERE a.attachment_id = ?`, []interface{}{req.AttachmentID},
			map[string]string{
				"attachment_id":   req.AttachmentID,
				"attachment_type": attachmentType,
				"message_id":      req.MessageID,
				"conversation_id": req.ConversationID,
				"file_id":         req.FileID,
			}, oh.StampServerSeq),
	}, oh.Done(map[string]interface{}{"attachment_id": req.AttachmentID}), refused)
}

// claimedFileSQL: a file claim holds the file or the thumbnail (none when ”) —
// a claim released too, whose file is being erased — or the file is queued for
// erasure (a public group's released file). Args: the file's id, the
// thumbnail's, twice.
const claimedFileSQL = `(EXISTS (SELECT 1 FROM file_claims WHERE file_id IN (?, NULLIF(?, '')))
	  OR EXISTS (SELECT 1 FROM file_erasures WHERE file_id IN (?, NULLIF(?, ''))))`

// reasonFileClaimed — a registration naming a file another upload's claim holds. Final: the file is not this message's to register.
const reasonFileClaimed = "file_claimed"

// reasonMessageDeleted — a registration for a deleted message. Final:
// the message is gone, and its file with it.
const reasonMessageDeleted = "message_deleted"

// claimedFiles checks the files a registration names against the claims its
// message took (attachment_files rows of the attachment): its file is the one
// the message claimed, and a thumbnail it names is the one claimed. Returns
// the claimed thumbnail ("" for none).
func claimedFiles(files []struct {
	FileID    string `json:"file_id"`
	MessageID string `json:"message_id"`
	Role      string `json:"role"`
}, messageID, fileID, thumbnailFileID string) (string, bool) {
	file, thumb := "", ""
	for _, f := range files {
		if f.MessageID != messageID {
			return "", false
		}
		switch f.Role {
		case "file":
			file = f.FileID
		case "thumbnail":
			thumb = f.FileID
		}
	}
	if file == "" || file != fileID {
		return "", false
	}
	if thumbnailFileID != "" && thumbnailFileID != thumb {
		return "", false
	}
	return thumb, true
}

// attachmentTypes: the kinds a receiving device draws (IMAGE, VIDEO, AUDIO,
// FILE), the client's AttachmentType. Nothing else is stored or announced.
var attachmentTypes = map[string]bool{"IMAGE": true, "VIDEO": true, "AUDIO": true, "FILE": true}

// The reasons a registration is refused for what it announces.
const (
	reasonAttachmentType = "attachment_type"
	reasonMimeType       = "mime_type"
)

// maxMimeTypeBytes: the longest mime type stored (RFC 6838 bounds each name to
// 127 characters; the whole is held to that here).
const maxMimeTypeBytes = 127

// validMimeType: `type/subtype`, each a restricted name of RFC 6838 (letters,
// digits and ! # $ & - ^ _ . +, starting with a letter or digit), optionally
// followed by parameters after a `;`, all printable ASCII, at most 127 bytes.
func validMimeType(m string) bool {
	if len(m) > maxMimeTypeBytes {
		return false
	}
	for i := 0; i < len(m); i++ {
		if m[i] < 0x20 || m[i] > 0x7e {
			return false
		}
	}
	head := m
	for i := 0; i < len(m); i++ {
		if m[i] == ';' {
			head = m[:i]
			break
		}
	}
	slash := -1
	for i := 0; i < len(head); i++ {
		if head[i] == '/' {
			if slash >= 0 {
				return false
			}
			slash = i
		}
	}
	if slash < 0 {
		return false
	}
	return restrictedName(head[:slash]) && restrictedName(head[slash+1:])
}

func restrictedName(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		alnum := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9'
		if i == 0 && !alnum {
			return false
		}
		if !alnum && !strings.ContainsRune("!#$&-^_.+", rune(c)) {
			return false
		}
	}
	return true
}
