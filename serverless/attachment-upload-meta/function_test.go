//go:build !wasip1

// attachment.upload-meta runs once, however often the outbox sends it: one commit holds the id's claim, the
// attachment row, its event built from that row, and its record; a request
// found recorded is answered as it was.
//
// An attachment id belongs to the message that holds its claim
// (migration 0108). The id is the sender's choice; accepted for another
// message, it would be announced to receivers as an attachment of the caller's
// message, and freeing it would erase the owner's file everywhere. The claim
// and the row are plain inserts in the commit, so an id another message holds
// fails it — executed in tests/specs/attachment-upload-meta-sql.test.ts.
//
// RULE FOR THIS FILE: every assertion traces to those contracts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const meta = `{"attachment_id":"att-1","attachment_type":"IMAGE","message_id":"msg-mallory","conversation_id":"conv-1","file_id":"0123456789abcdef0123456789abcdef","mime_type":"image/jpeg","sealed_bytes":1105}`

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// claimedFile: the files message-create claimed for att-1, its message's.
const claimedFile = `{"rows":[{"file_id":"0123456789abcdef0123456789abcdef","message_id":"msg-mallory","role":"file"}]}`

// script answers, in order: the caller, its record read, membership, the
// parent message, the attachment's claimed files. (The tier and the quota are
// the reservation's, judged before the upload.)
func script(record, parentConversation string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-m"
	oh.Host.QueryResults = []string{
		`[{"user_id":"mallory","is_active":1}]`,
		record,
		`[{"c":1}]`,
		`{"rows":[{"sender_id":"mallory","conversation_id":"` + parentConversation + `"}]}`,
		claimedFile,
	}
	oh.Host.TxResults = []string{oh.TxAuto}
	// The stored objects, as storage_stat measures them: the file its
	// reserved sealed size, the thumbnails some stored size.
	oh.FileStoredAs(fileID, "complete", 1105)
	oh.FileStoredAs(thumbID, "complete", 2048)
}

const (
	fileID  = "0123456789abcdef0123456789abcdef"
	thumbID = "fedcba9876543210fedcba9876543210"
)

// failedAt is a commit the host rolled back at statement `i`, which broke a
// constraint.
func failedAt(i int) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "constraint failed", "code": "CONSTRAINT_VIOLATION"}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}

func nothingAnnounced(t *testing.T) {
	t.Helper()
	if len(oh.Host.Executes) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing may be written apart or announced; executes %v publishes %v", oh.Host.Executes, oh.Host.Publishes)
	}
}

func TestUploadMeta_isOneCommitAnsweredAtItsRecordedSeq(t *testing.T) {
	script(oh.NoRecord, "conv-1")

	ack := oh.RunMain(t, main, meta)

	// MUTATION: the claim written apart, before the commit (as it was) — a
	// failure after it leaves an id claimed for an attachment never stored.
	ops := oh.CommitWith(t, "INSERT INTO attachment_claims", "INSERT INTO message_attachments",
		"INSERT INTO events", "INSERT INTO idempotency_log")
	if len(oh.Host.Executes) != 0 {
		t.Fatalf("nothing is written outside the commit; executes %v", oh.Host.Executes)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("attachment.upload-meta", "mallory", "att-1")) {
		t.Fatalf("the record is the caller's own key for this attachment id, got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) || !strings.Contains(ack, `"attachment_id":"att-1"`) {
		t.Fatalf("the attachment is answered with the seq its record holds, got %s", ack)
	}
	if !oh.HomeWakeOwed(ops, "conversation/conv-1") {
		t.Fatalf("the commit owes the conversation its wake; ops %v", ops)
	}
}

func TestUploadMeta_theClaimAndTheRowArePlainInserts(t *testing.T) {
	script(oh.NoRecord, "conv-1")

	oh.RunMain(t, main, meta)

	ops := oh.CommitWith(t, "INSERT INTO attachment_claims")
	// MUTATION: INSERT OR IGNORE on the row (as it was) — an id another
	// message's row holds is skipped, and announced as this message's anyway.
	if row := oh.SQLOf(ops, "INTO message_attachments"); strings.Contains(row, "OR IGNORE") || strings.Contains(row, "ON CONFLICT") {
		t.Fatalf("the row is a plain insert; got %s", row)
	}
	// MUTATION: the claim as INSERT OR IGNORE — an id another message holds
	// passes, and this message announces it.
	claim := oh.SQLOf(ops, "INSERT INTO attachment_claims")
	if strings.Contains(claim, "OR IGNORE") || strings.Contains(claim, "ON CONFLICT") ||
		!strings.Contains(claim, "NOT EXISTS (SELECT 1 FROM attachment_claims WHERE attachment_id = ? AND message_id = ?)") {
		t.Fatalf("the claim is inserted unless this message holds it already; got %s", claim)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO attachment_claims"); !strings.HasPrefix(got, "[[att-1 msg-mallory conv-1 att-1 msg-mallory ") {
		t.Fatalf("the claim binds this id to this message, got %s", got)
	}
}

func TestUploadMeta_anIdAnotherMessageHoldsIsRefusedTaken(t *testing.T) {
	// The seq's two statements, the record, then the change: the claim (3) and
	// the row (4).
	for _, at := range []int{3, 4} {
		script(oh.NoRecord, "conv-1")
		oh.Host.TxResults = []string{failedAt(at)}

		ack := oh.RunMain(t, main, meta)

		// MUTATION: the claim's or the row's constraint answered as storage
		// trouble — the client retries an id someone else holds, eight times.
		if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, `"taken"`) || !strings.Contains(ack, `"retryable":false`) {
			t.Fatalf("an id another message holds (statement %d) is refused CONFLICT taken, got %s", at, ack)
		}
		nothingAnnounced(t)
	}
}

func TestUploadMeta_theEventIsTheRowAsTheCommitStoredIt(t *testing.T) {
	script(oh.NoRecord, "conv-1")

	oh.RunMain(t, main, meta)

	ops := oh.CommitWith(t, "INSERT INTO events")
	sql := oh.SQLOf(ops, "INSERT INTO events")
	// MUTATION: the event built from the request alone — it is sent whether
	// or not the row was written, and without where its message was created.
	if !strings.Contains(sql, attachmentJSON("a", "m")) ||
		!strings.Contains(sql, "FROM message_attachments a JOIN messages m ON m.message_id = a.message_id") {
		t.Fatalf("the event's payload is the stored row and its message; got %s", sql)
	}
	// MUTATION: created_seq dropped from the payload — every member who joined
	// after the message is handed the file's name, type and size.
	if !strings.Contains(attachmentJSON("a", "m"), "'created_seq', m.created_seq") {
		t.Fatal("the event carries where its message was created")
	}
	// MUTATION: the stamp dropped.
	if !strings.Contains(sql, "'$.server_seq'") {
		t.Fatalf("the event carries the write's own seq as server_seq; got %s", sql)
	}
}

func TestUploadMeta_aRequestMadeAlreadyIsAnsweredAsItWasWithTheQuotaFull(t *testing.T) {
	// The attachment landed and its ack was lost: its own size now counts
	// toward the caller's storage, and the quota is full. Nothing past the
	// record read is scripted.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-m"
	oh.Host.QueryResults = []string{`[{"user_id":"mallory","is_active":1}]`,
		oh.RecordedRow(t, decoded(t, meta), true, 4, `{"result":{"attachment_id":"att-1","server_seq":4}}`), oh.NothingOwed}

	ack := oh.RunMain(t, main, meta)

	// MUTATION: BeginWrite moved after the quota gate — TIER_GATE for an
	// attachment that was stored.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) || !strings.Contains(ack, `"attachment_id":"att-1"`) {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("a replay writes nothing; tx=%v", oh.Host.TxOps)
	}
	nothingAnnounced(t)
}

func TestUploadMeta_anotherRequestUnderTheSameIdIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-m"
	other := decoded(t, meta)
	other.FileID = "99990000aaaabbbbccccddddeeeeffff"
	oh.Host.QueryResults = []string{`[{"user_id":"mallory","is_active":1}]`,
		oh.RecordedRow(t, other, true, 4, `{"result":{"attachment_id":"att-1","server_seq":4}}`)}

	ack := oh.RunMain(t, main, meta)

	// MUTATION: the record's digest not compared with this request's (the
	// builder's answerRecorded) — another file under this id is answered as
	// stored, and never is.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded id is refused and writes nothing, got %s", ack)
	}
}

func TestUploadMeta_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-m"
	oh.Host.QueryResults = []string{`[{"user_id":"mallory","is_active":1}]`} // the record read fails

	ack := oh.RunMain(t, main, meta)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, nothing written; got %s", ack)
	}
}

func TestUploadMeta_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	script(oh.NoRecord, "conv-1")
	oh.Host.TxResults = nil

	ack := oh.RunMain(t, main, meta)

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("a failed commit is refused retryably; got %s", ack)
	}
	nothingAnnounced(t)
}

// Every gate the attachment had still refuses, and writes nothing.
func TestUploadMeta_gatesStillRefuse(t *testing.T) {
	long := strings.Replace(meta, `"att-1"`, `"`+strings.Repeat("a", oh.MaxAttachmentIDLength+1)+`"`, 1)
	cases := []struct {
		name, body, code string
		at               int
		answer           string
	}{
		// MUTATION: the required-fields check removed.
		{"no file id", strings.Replace(meta, `"file_id":"0123456789abcdef0123456789abcdef",`, "", 1), "VALIDATION_FAILED", -1, ""},
		// MUTATION: the thumbnail's file id unchecked — pasted into an unpin's
		// URL by a later clear.
		// MUTATION: a content id accepted — an upload of the old kind, which no
		// route can read or delete, registered as the group's file.
		{"a content id", strings.Replace(meta, `"file_id":"0123456789abcdef0123456789abcdef",`,
			`"file_id":"QmeXma3ji1sjjoiWe59iPsuTHWFe6rmJjCZtfxj3ys5k5H",`, 1), "VALIDATION_FAILED", -1, ""},
		{"a thumbnail that is no file id", strings.Replace(meta, `"file_id":"0123456789abcdef0123456789abcdef",`,
			`"file_id":"0123456789abcdef0123456789abcdef","thumbnail_file_id":"x?immediate=true",`, 1), "VALIDATION_FAILED", -1, ""},
		// MUTATION: the id's length unbounded — a claim no one deletes holds
		// whatever the caller sends.
		{"an id too long", long, "VALIDATION_FAILED", -1, ""},
		// MUTATION: the participant gate removed.
		{"not a participant", meta, "AUTH_FORBIDDEN", 2, `[]`},
		// MUTATION: the parent message's emptiness unchecked.
		{"no message", meta, "NOT_FOUND", 3, `{"rows":[]}`},
		// MUTATION: the message's conversation unchecked — an attachment
		// announced on one conversation for a message of another.
		{"a message of another conversation", meta, "AUTH_FORBIDDEN", 3, `{"rows":[{"sender_id":"mallory","conversation_id":"conv-2"}]}`},
		// MUTATION: the sender check removed — a member attaches files to
		// another's message.
		{"another's message", meta, "AUTH_FORBIDDEN", 3, `{"rows":[{"sender_id":"alice","conversation_id":"conv-1"}]}`},
		// MUTATION: the size's sign unchecked — a negative size counts back
		// what the caller used, a zero counts nothing.
		{"a negative size", strings.Replace(meta, `"sealed_bytes":1105`, `"sealed_bytes":-500000000`, 1), "VALIDATION_FAILED", -1, ""},
		{"no size", strings.Replace(meta, `,"sealed_bytes":1105`, "", 1), "VALIDATION_FAILED", -1, ""},
		// MUTATION: any positive size taken — the plaintext size of a 10-byte
		// file stated beside its padded object.
		{"a size that is not padded", strings.Replace(meta, `"sealed_bytes":1105`, `"sealed_bytes":10`, 1), "VALIDATION_FAILED", -1, ""},
		{"the old field", strings.Replace(meta, `"sealed_bytes":1105`, `"size_bytes":10`, 1), "VALIDATION_FAILED", -1, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			script(oh.NoRecord, "conv-1")
			if c.at >= 0 {
				oh.Host.QueryResults[c.at] = c.answer
			}

			ack := oh.RunMain(t, main, c.body)

			if !strings.Contains(ack, `"`+c.code+`"`) || len(oh.Host.TxOps) != 0 {
				t.Fatalf("refused %s and nothing written; got %s tx=%v", c.code, ack, oh.Host.TxOps)
			}
			nothingAnnounced(t)
		})
	}
}

func TestUploadMeta_onlyTheFilesItsMessageClaimedAreRegistered(t *testing.T) {
	for name, files := range map[string]string{
		// MUTATION: the claims unchecked — a recipient names the sender's file
		// as their own attachment's, then releases it, or holds it pinned
		// after the sender deleted it.
		"another message's file": `{"rows":[{"file_id":"0123456789abcdef0123456789abcdef","message_id":"msg-victim","role":"file"}]}`,
		"another file":           `{"rows":[{"file_id":"abababababababababababababababab","message_id":"msg-mallory","role":"file"}]}`,
		"no claim at all":        `{"rows":[]}`,
	} {
		script(oh.NoRecord, "conv-1")
		oh.Host.QueryResults[4] = files
		ack := oh.RunMain(t, main, meta)
		if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused, nothing written; got %s", name, ack)
		}
	}
}

func TestUploadMeta_theThumbnailIsTheOneClaimed(t *testing.T) {
	script(oh.NoRecord, "conv-1")
	oh.Host.QueryResults[4] = `{"rows":[{"file_id":"0123456789abcdef0123456789abcdef","message_id":"msg-mallory","role":"file"},` +
		`{"file_id":"fedcba9876543210fedcba9876543210","message_id":"msg-mallory","role":"thumbnail"}]}`

	oh.RunMain(t, main, meta) // the request names no thumbnail

	if got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO message_attachments"), "INSERT INTO message_attachments"); !strings.Contains(got, "fedcba9876543210fedcba9876543210") {
		t.Fatalf("the claimed thumbnail is stored; got %s", got)
	}
	script(oh.NoRecord, "conv-1")
	ack := oh.RunMain(t, main, strings.Replace(meta, `"mime_type"`, `"thumbnail_file_id":"11112222333344445555666677778888","mime_type"`, 1))
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("a thumbnail no claim names is refused; got %s", ack)
	}
}

// An attachment is stored only under its reservation: the caller's,
// live, for this plaintext size — the commit's guard — and the reservation is
// consumed by the commit that stores the row. Executed against real SQLite by
// tests/specs/attachment-upload-meta-sql.test.ts.
func TestUploadMeta_storesOnlyUnderALiveReservation(t *testing.T) {
	script(oh.NoRecord, "conv-1")
	oh.RunMain(t, main, meta)
	ops := oh.CommitWith(t, "INSERT INTO attachment_claims")

	// MUTATION: the guard dropped — a file nobody reserved is stored, its cap
	// and quota judged by nobody.
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	if !strings.Contains(record, "FROM attachment_reservations") ||
		!strings.Contains(record, "WHERE attachment_id = ? AND user_id = ? AND sealed_bytes = ? AND expires_at > ?") {
		t.Fatalf("the commit is guarded by the caller's live reservation of this size; got %s", record)
	}
	// Each way the guard fails has its own name, final.
	for _, reason := range []string{"reservation_missing", "reservation_expired", "size_differs_from_reservation"} {
		if !strings.Contains(record, "'"+reason+"'") {
			t.Fatalf("the refusal names %s; got %s", reason, record)
		}
	}
	if strings.Contains(record, "'retryable', json('true')") {
		t.Fatal("a refusal of the reservation is never retryable")
	}
	// MUTATION: the reservation kept — it would count against the quota beside
	// the row that now counts the same file.
	consume := oh.SQLOf(ops, "DELETE FROM attachment_reservations")
	if !strings.Contains(consume, "attachment_id = ? AND user_id = ?") || !strings.Contains(consume, "applied = 1") {
		t.Fatalf("the reservation is consumed in the commit, only when it applies; got %s", consume)
	}
	// MUTATION: the row or the claim written whether or not the guard held.
	for _, stmt := range []string{"INSERT INTO attachment_claims", "INTO message_attachments"} {
		if !strings.Contains(oh.SQLOf(ops, stmt), "applied = 1") {
			t.Fatalf("%s runs only when the guard held", stmt)
		}
	}

	// Refused in its commit: nothing announced.
	script(oh.NoRecord, "conv-1")
	oh.Host.TxResults = []string{oh.TxAutoRefused}
	ack := oh.RunMain(t, main, meta)
	if strings.Contains(ack, `"ok":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a refused registration is answered as refused and wakes nobody; got %s", ack)
	}
}

// A FILE'S NAME IS NOT THE SERVER'S: it rides inside the
// sealed body. An older build still sends `original_name`; the commit neither
// stores it nor announces it.
func TestUploadMeta_neitherStoresNorAnnouncesAFileName(t *testing.T) {
	script(oh.NoRecord, "conv-1")

	oh.RunMain(t, main, strings.Replace(meta, `"sealed_bytes":1105`, `"sealed_bytes":1105,"original_name":"passport_scan.pdf"`, 1))

	ops := oh.CommitWith(t, "INTO message_attachments")
	// MUTATION: the name stored in `file_name`, or carried on the event.
	for _, op := range ops {
		if strings.Contains(op.SQL, "file_name") || strings.Contains(op.SQL, "original_name") ||
			strings.Contains(oh.ArgsOf([]oh.TxOp{op}, ""), "passport_scan") {
			t.Fatalf("no statement of the commit names the file; got %s %v", op.SQL, op.Args)
		}
	}
}

// A WRITE INTO A CONVERSATION IS AN ACCEPTED MEMBER'S, JUDGED IN THE COMMIT: the membership read before the commit is a name for the
// refusal; the guard holds it. Executed in tests/specs/attachment-upload-meta-sql.
func TestUploadMeta_theGuardHoldsTheMembership(t *testing.T) {
	script(oh.NoRecord, "conv-1")

	oh.RunMain(t, main, meta)

	record := oh.SQLOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log")
	// MUTATION: the guard back to the reservation alone — a member removed
	// between the read and the commit still registers a file.
	if !strings.Contains(record, oh.MemberStands("conv-1", "mallory").SQL) {
		t.Fatalf("the guard holds the membership; got %s", record)
	}
	if !strings.Contains(record, "'"+oh.ReasonNotAParticipant+"'") {
		t.Fatalf("the refusal names %s; got %s", oh.ReasonNotAParticipant, record)
	}
	// MUTATION: a person's block read back (the server holds none).
	if strings.Contains(record, "user_blocks") {
		t.Fatalf("no person's block is judged; got %s", record)
	}
}

// The stored file is measured before the commit and must be exactly
// the reserved sealed size; the claimed thumbnail is measured and its stored
// size written on the row (counted with the file in the sender's storage).
// Neither is the client's word. Nothing is written on a refusal.
func TestUploadMeta_bug925_theStoredFileMustBeTheReservedSize(t *testing.T) {
	for name, c := range map[string]struct {
		script    func()
		want      string
		retryable bool
	}{
		"a larger file":        {func() { oh.FileStoredAs(fileID, "complete", 1105+4096) }, `"reason":"stored_size_differs"`, false},
		"a file not held":      {func() { oh.FileStatRefusedAs(fileID, "NOT_FOUND") }, `"reason":"file_not_stored"`, false},
		"unknown code":         {func() { oh.FileStatRefusedAs(fileID, "FILE_NOT_VISIBLE") }, `"retryable":true`, true},
		"not completed":        {func() { oh.FileStoredAs(fileID, "uploading", 1105) }, `"reason":"stored_file_incomplete"`, true},
		"the stat failed":      {func() { delete(oh.FileStats, fileID) }, `"STORAGE_ERROR"`, true},
		"a thumbnail failed":   {func() { delete(oh.FileStats, thumbID) }, `"STORAGE_ERROR"`, true},
		"a thumbnail not held": {func() { oh.FileStatRefusedAs(thumbID, "NOT_FOUND") }, `"reason":"file_not_stored"`, false},
		// One byte past a thumbnail at its cap, sealed.
		"a thumbnail past its cap": {func() { oh.FileStoredAs(thumbID, "complete", oh.ThumbnailMaxSealedBytes()+1) },
			`"reason":"stored_too_large"`, false},
	} {
		script(oh.NoRecord, "conv-1")
		oh.Host.QueryResults[4] = `{"rows":[{"file_id":"` + fileID + `","message_id":"msg-mallory","role":"file"},` +
			`{"file_id":"` + thumbID + `","message_id":"msg-mallory","role":"thumbnail"}]}`
		c.script()
		ack := oh.RunMain(t, main, meta)
		// MUTATION: the stat dropped or its answer ignored — the quota counts the
		// reserved size while a larger object is pinned.
		if !strings.Contains(ack, c.want) || strings.Contains(ack, `"retryable":true`) != c.retryable || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused, nothing written; got %s %v", name, ack, oh.Host.TxOps)
		}
	}
}

func TestUploadMeta_bug925_theThumbnailsStoredSizeIsWrittenOnTheRow(t *testing.T) {
	script(oh.NoRecord, "conv-1")
	oh.Host.QueryResults[4] = `{"rows":[{"file_id":"` + fileID + `","message_id":"msg-mallory","role":"file"},` +
		`{"file_id":"` + thumbID + `","message_id":"msg-mallory","role":"thumbnail"}]}`
	oh.FileStoredAs(thumbID, "complete", 3072)
	oh.RunMain(t, main, meta)
	ops := oh.CommitWith(t, "INSERT INTO message_attachments")
	row := oh.SQLOf(ops, "INSERT INTO message_attachments")
	// MUTATION: the thumbnail's size not stored — a public group's thumbnail is
	// pinned and counted nowhere.
	if !strings.Contains(row, "thumbnail_size") || !strings.Contains(oh.ArgsOf(ops, "INSERT INTO message_attachments"), " 3072 ") {
		t.Fatalf("the measured thumbnail size is on the row: %s %s", row, oh.ArgsOf(ops, "INSERT INTO message_attachments"))
	}
	if len(oh.FileStatCalls) != 2 || oh.FileStatCalls[0] != fileID || oh.FileStatCalls[1] != thumbID {
		t.Fatalf("the file and the claimed thumbnail are measured: %v", oh.FileStatCalls)
	}
}

// A thumbnail at its cap, sealed, is a thumbnail: the bound
// is the largest one the client makes, not one byte less.
func TestUploadMeta_aThumbnailAtItsCapIsStored(t *testing.T) {
	script(oh.NoRecord, "conv-1")
	oh.Host.QueryResults[4] = `{"rows":[{"file_id":"` + fileID + `","message_id":"msg-mallory","role":"file"},` +
		`{"file_id":"` + thumbID + `","message_id":"msg-mallory","role":"thumbnail"}]}`
	oh.FileStoredAs(thumbID, "complete", oh.ThumbnailMaxSealedBytes())
	oh.RunMain(t, main, meta)
	oh.CommitWith(t, "INSERT INTO message_attachments")
	if _, ok := oh.PaddedOfSealed(oh.ThumbnailMaxSealedBytes()); !ok {
		t.Fatalf("the bound is the size of a sealed file: %d", oh.ThumbnailMaxSealedBytes())
	}
}

func TestUploadMeta_bug925_noThumbnailIsNoSizeAndNoStat(t *testing.T) {
	script(oh.NoRecord, "conv-1")
	oh.RunMain(t, main, meta)
	if len(oh.FileStatCalls) != 1 {
		t.Fatalf("only the file is measured: %v", oh.FileStatCalls)
	}
}

func TestUploadMeta_bug925_theKindAndTheMimeTypeAreHeldToTheirShape(t *testing.T) {
	for name, c := range map[string]struct {
		body string
		want string
	}{
		"no kind":           {strings.Replace(meta, `"attachment_type":"IMAGE",`, ``, 1), `"reason":"attachment_type"`},
		"an EXE kind":       {strings.Replace(meta, `"IMAGE"`, `"EXE"`, 1), `"reason":"attachment_type"`},
		"a lower-case kind": {strings.Replace(meta, `"IMAGE"`, `"image"`, 1), `"reason":"attachment_type"`},
		"a 4 KiB mime":      {strings.Replace(meta, `"image/jpeg"`, `"image/`+strings.Repeat("a", 4096)+`"`, 1), `"reason":"mime_type"`},
		"a 128-byte mime":   {strings.Replace(meta, `"image/jpeg"`, `"image/`+strings.Repeat("a", 122)+`"`, 1), `"reason":"mime_type"`},
		"no slash":          {strings.Replace(meta, `"image/jpeg"`, `"imagejpeg"`, 1), `"reason":"mime_type"`},
		"two slashes":       {strings.Replace(meta, `"image/jpeg"`, `"image/jp/eg"`, 1), `"reason":"mime_type"`},
		"a control byte":    {strings.Replace(meta, `"image/jpeg"`, `"image/jp\u0007eg"`, 1), `"reason":"mime_type"`},
		"non-ascii":         {strings.Replace(meta, `"image/jpeg"`, `"image/jpég"`, 1), `"reason":"mime_type"`},
		"html in it":        {strings.Replace(meta, `"image/jpeg"`, `"image/<b>"`, 1), `"reason":"mime_type"`},
	} {
		script(oh.NoRecord, "conv-1")
		ack := oh.RunMain(t, main, c.body)
		// MUTATION: the check dropped — what the client sent reaches every member.
		if !strings.Contains(ack, c.want) || !strings.Contains(ack, `"retryable":false`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused for good, nothing written; got %s", name, ack)
		}
	}
	for _, mime := range []string{"image/jpeg", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		"text/plain; charset=utf-8", "audio/mp4", "image/svg+xml", "video/quicktime"} {
		script(oh.NoRecord, "conv-1")
		ack := oh.RunMain(t, main, strings.Replace(meta, `"image/jpeg"`, `"`+mime+`"`, 1))
		if strings.Contains(ack, `"ok":false`) {
			t.Fatalf("%s is a mime type: %s", mime, ack)
		}
	}
	// A registration with no mime type at all is still taken (a file the phone
	// could not type).
	script(oh.NoRecord, "conv-1")
	if ack := oh.RunMain(t, main, strings.Replace(meta, `,"mime_type":"image/jpeg"`, ``, 1)); strings.Contains(ack, `"ok":false`) {
		t.Fatalf("no mime type is taken: %s", ack)
	}
	for _, kind := range []string{"IMAGE", "VIDEO", "AUDIO", "FILE"} {
		script(oh.NoRecord, "conv-1")
		if ack := oh.RunMain(t, main, strings.Replace(meta, `"IMAGE"`, `"`+kind+`"`, 1)); strings.Contains(ack, `"ok":false`) {
			t.Fatalf("%s is a kind: %s", kind, ack)
		}
	}
}
