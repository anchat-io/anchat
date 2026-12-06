//go:build !wasip1

// message.edit runs once, however often the outbox sends it: one commit holds the new version, the devices it
// is owed to, its event, its record and the feed copies it owes; it applies
// only to a message not deleted; and an edit found recorded is answered as it
// was — before the gates, so a device removed since still hears that an edit
// it landed was delivered.
//
// RULE FOR THIS FILE: every assertion traces to that contract or to a gate the
// edit had before it. The edit's own SQL — the guard, the version, the event
// and copies built from the row as written — is executed in
// tests/specs/message-edit-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// V is the version id the fixtures carry.
const V = "0123456789abcdef0123456789abcdef"

const edit = `{"message_id":"m-1","conversation_id":"c-1","edit_nonce":"0123456789abcdef0123456789abcdef",` +
	`"encrypted_content":"AAAA","encryption_version":4,"edited_at":"2026-09-24T12:00:00.000Z",` +
	`"sender_device_id":"ios-b","base_seq":7}`

const finished = `[{"user_id":"user-1","is_active":1}]`

const (
	standingDevice = `{"results":[{"rows":[{"device_id":"ios-b","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`
	removedDevice  = `{"results":[{"rows":[]},{"rows":[{"device_id":"ios-b"}]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`
	// Who is told of an edit of m-1: every accepted member, alice and the sender
	// (the join floor left the server with the private groups).
	entitled = `{"results":[{"rows":[{"user_id":"alice"},{"user_id":"user-1"}]}]}`
)

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// script: the caller, `record` for the record read, the owner read, and the
// batches — the device's standing, then (`more`) the claims and who is told.
func script(record string, device string, more ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, record, `[{"sender_id":"user-1"}]`, oh.NothingOwed}
	oh.Host.BatchResults = append([]string{device}, more...)
	oh.Host.TxResults = []string{oh.TxAuto}
}

// edits scripts an edit that reaches its commit.
func edits() { script(oh.NoRecord, standingDevice, entitled) }

func wroteNothing(t *testing.T) {
	t.Helper()
	if w := oh.WriteTxs(t); len(w) != 0 {
		t.Fatalf("nothing may be written; wrote %v", w)
	}
}

func TestEdit_isOneCommitOfVersionOwedRowsEventRecordAndCopies(t *testing.T) {
	edits()

	out := oh.RunMain(t, main, edit)

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"server_seq":9`) ||
		!strings.Contains(out, `"edited_at":"2026-09-24T12:00:00.000Z"`) {
		t.Fatalf("the edit lands, answered at the seq its record holds; got %s", out)
	}
	// MUTATION: the feed copies appended after the commit with no record — a
	// crash after the commit loses them for good.
	ops := oh.CommitWith(t, "UPDATE messages", "INSERT INTO events",
		"INSERT INTO idempotency_log", "INSERT INTO fanout_owed")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("message.edit", "user-1", oh.RequestKey("m-1", V))) {
		t.Fatalf("the record is the caller's own key for this message's version; got %s", got)
	}
	update := oh.SQLOf(ops, "UPDATE messages")
	for _, must := range []string{
		// MUTATION: the seq taken apart from the write — a slower edit moves
		// the row back.
		"server_seq = (SELECT next_seq FROM event_seq WHERE topic = ?)",
		// MUTATION: no version — an ack of the old body takes the new one off the queue.
		"version_id = ?",
		// MUTATION: the write not held to the guard — an edit refused because
		// the message was deleted writes its body back onto the deleted row.
		"idempotency_log WHERE key = ? AND applied = 1",
	} {
		if !strings.Contains(update, must) {
			t.Fatalf("the write must hold %q; it is %s", must, update)
		}
	}
	// MUTATION: the sealing device not recorded — a retry of this version is
	// routed to the device that sealed the one before it.
	if !strings.Contains(update, "sealed_by_device_id = ?") ||
		!strings.Contains(oh.ArgsOf(ops, "UPDATE messages"), V+" ios-b") {
		t.Fatalf("the edit records the device that sealed it; got %s / %s", update, oh.ArgsOf(ops, "UPDATE messages"))
	}
	if len(oh.WriteTxs(t)) != 1 {
		t.Fatalf("one commit; got %v", oh.WriteTxs(t))
	}
	// MUTATION: the conversation's wake published directly after the commit —
	// lost on a failure there, never sent again by a retry or the sweep.
	if !oh.HomeWakeOwed(ops, "conversation/c-1") {
		t.Fatalf("the commit owes the conversation its wake; got %v", ops)
	}
}

func TestEdit_isGuardedOnTheMessageNotBeingDeleted(t *testing.T) {
	edits()

	oh.RunMain(t, main, edit)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	// MUTATION: the guard dropped — an edit of a message deleted since lands.
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	if !strings.Contains(record, "deleted_at IS NULL") {
		t.Fatalf("the record holds whether the message still stood; got %s", record)
	}
}

// The author's edit is taken only from a device that knew the
// last edit of the message, and records itself as that decision.
func TestEdit_isJudgedByWhatItsDeviceKnewAndRecordsItself(t *testing.T) {
	edits()

	oh.RunMain(t, main, edit)

	ops := oh.CommitWith(t, "UPDATE messages", "INSERT INTO state_decisions")
	// MUTATION: the decision guard dropped, or its base not the request's.
	if bad := oh.DecidedBy(ops, "user-1", "conversation/c-1", "message-edit", "m-1", nil, 7); bad != "" {
		t.Fatal(bad)
	}
	// The refusal tells the two facts apart: a stale edit, and — when the
	// message is gone — message_deleted (run in tests/specs/message-edit-sql).
	// MUTATION: the stale refusal dropped from the answer.
	if record := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(record, "'stale_write'") {
		t.Fatalf("the refusal names a stale edit; got %s", record)
	}
}

func TestEdit_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	edits()

	out := oh.RunMain(t, main, strings.Replace(edit, `,"base_seq":7`, "", 1))

	// MUTATION: an absent base_seq taken as 0.
	if !strings.Contains(out, "base_seq_required") {
		t.Fatalf("an edit without base_seq is refused, got %s", out)
	}
	wroteNothing(t)
}

func TestEdit_announcesAndCopiesTheRowAsTheCommitWroteIt(t *testing.T) {
	edits()

	oh.RunMain(t, main, edit)

	ops := oh.CommitWith(t, "INSERT INTO events", "INSERT INTO fanout_owed")
	// MUTATION: the payload read before the commit (BuildMessageWake) — the
	// event carries what the commit overwrote.
	event := oh.SQLOf(ops, "INSERT INTO events")
	if !strings.Contains(event, "FROM messages m WHERE m.message_id = ?") || !strings.Contains(event, "'encrypted_content'") {
		t.Fatalf("the event is built from the row the commit wrote; got %s", event)
	}
	if strings.Contains(oh.ArgsOf(ops, "INSERT INTO events"), "AAAA") {
		t.Fatalf("no payload is carried in from the request; got %s", oh.ArgsOf(ops, "INSERT INTO events"))
	}
	copies := oh.ArgsOf(ops, "INSERT INTO fanout_owed")
	// MUTATION: a member left out, or one who has not accepted fed.
	if !strings.Contains(copies, `["alice","user-1"]`) {
		t.Fatalf("the copies go to every accepted member; got %s", copies)
	}
	feed := ""
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && strings.Contains(op.SQL, "json_each") {
			feed = op.SQL
		}
	}
	if !strings.Contains(feed, "'$.server_seq'") {
		t.Fatalf("each copy carries the commit's seq as the message's version; got %s", feed)
	}
	// MUTATION: the edited row back on the feeds — its body N+1
	// times in the events log, and downloaded again from the owed queue.
	if !strings.Contains(feed, oh.MessageEditNoticeJSON("m", "c")) || strings.Contains(feed, "encrypted_content") ||
		strings.Contains(feed, "metadata") || !strings.Contains(copies, "message.edit-notice") {
		t.Fatalf("a feed copy of an edit is its notice, with no body; got %s / %s", feed, copies)
	}
}

func TestEdit_refusedByItsGuardAnswersItsRefusalAndWakesNothing(t *testing.T) {
	edits()
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	out := oh.RunMain(t, main, edit)

	// MUTATION: the refusal answered done — the outbox marks synced an edit
	// that never landed.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, `"reason":"message_deleted"`) ||
		!strings.Contains(out, `"retryable":false`) {
		t.Fatalf("an edit of a message deleted meanwhile is refused for good; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced; got %v", oh.Host.Publishes)
	}
}

func TestEdit_aRefusalMadeAlreadyIsAnsweredAsItWas(t *testing.T) {
	script(oh.RecordedRow(t, decoded(t, edit).digested(), false, 0,
		`{"result":null,"error":{"code":"CONFLICT","message":"message_deleted","details":{"reason":"message_deleted"}}}`),
		standingDevice)

	out := oh.RunMain(t, main, edit)

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "message_deleted") {
		t.Fatalf("the recorded refusal, again; got %s", out)
	}
	wroteNothing(t)
}

func TestEdit_anEditMadeAlreadyIsAnsweredAsItWasBeforeTheGates(t *testing.T) {
	// The edit landed, the ack was lost, the device was removed and the
	// message deleted; it retried. It must hear "delivered".
	script(oh.RecordedRow(t, decoded(t, edit).digested(), true, 7,
		`{"result":{"message_id":"m-1","edited_at":"2026-09-24T12:00:00.000Z","server_seq":7}}`), removedDevice)

	out := oh.RunMain(t, main, edit)

	// MUTATION: the record read below the device gate — a landed edit
	// answered DEVICE_REVOKED, and marked failed.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"server_seq":7`) {
		t.Fatalf("a replay is answered as delivered; got %s", out)
	}
	wroteNothing(t)
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay announces nothing; got %v", oh.Host.Publishes)
	}
}

func TestEdit_theSameEditFromTheProvisionedDeviceIsTheSameEdit(t *testing.T) {
	first := decoded(t, strings.Replace(edit, `"sender_device_id":"ios-b"`, `"sender_device_id":""`, 1))
	script(oh.RecordedRow(t, first.digested(), true, 7, `{"result":{"message_id":"m-1","server_seq":7}}`), standingDevice)

	out := oh.RunMain(t, main, edit)

	// MUTATION: the device digested — the same edit refused as another request.
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("answered as made; got %s", out)
	}
}

func TestEdit_anotherBodyUnderTheSameVersionIsAConflict(t *testing.T) {
	other := decoded(t, strings.Replace(edit, `"AAAA"`, `"BBBB"`, 1))
	script(oh.RecordedRow(t, other.digested(), true, 7, `{"result":{"message_id":"m-1","server_seq":7}}`), standingDevice)

	out := oh.RunMain(t, main, edit)

	// MUTATION: the digest not compared — a different body answered as edited.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "request_key_reused") {
		t.Fatalf("another request under the key is refused; got %s", out)
	}
	wroteNothing(t)
}

func TestEdit_aRecordThatCouldNotBeReadIsRetryableAndWritesNothing(t *testing.T) {
	script(``, standingDevice) // the record read: no answer

	out := oh.RunMain(t, main, edit)

	// MUTATION: a failed read taken for "not made" — the edit runs again.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("refused retryably; got %s", out)
	}
	wroteNothing(t)
}

func TestEdit_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	edits()
	oh.Host.TxResults = nil

	out := oh.RunMain(t, main, edit)

	if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("a failed commit is retried; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing announced; got %v", oh.Host.Publishes)
	}
}

func TestEdit_refusesARemovedDevice(t *testing.T) {
	script(oh.NoRecord, removedDevice)
	out := oh.RunMain(t, main, edit)
	// MUTATION: the device gate dropped.
	if !strings.Contains(out, `"DEVICE_REVOKED"`) {
		t.Fatalf("a removed device must not edit; got %s", out)
	}
	wroteNothing(t)
}

func TestEdit_onlyTheSenderEdits(t *testing.T) {
	edits()
	oh.Host.QueryResults[2] = `[{"sender_id":"user-9"}]`
	out := oh.RunMain(t, main, edit)
	// MUTATION: the ownership gate dropped.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("another's message is not edited; got %s", out)
	}
	wroteNothing(t)

	edits()
	oh.Host.QueryResults[2] = `[]`
	if out := oh.RunMain(t, main, edit); !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("a message not found is said; got %s", out)
	}
	wroteNothing(t)
}

// Who is told of the edit is read before anything is written; a
// failure refuses the edit retryably instead of landing it unannounced.
func TestEdit_aFailedReadOfWhoIsToldWritesNothing(t *testing.T) {
	script(oh.NoRecord, standingDevice, `{"error":"boom"}`)
	out := oh.RunMain(t, main, edit)
	// MUTATION: the read's failure ignored — edited, and members never told.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("refused retryably; got %s", out)
	}
	wroteNothing(t)
}

func TestEdit_withoutANonceIsRefused(t *testing.T) {
	edits()
	out := oh.RunMain(t, main, strings.Replace(edit, `"edit_nonce":"`+V+`"`, `"edit_nonce":""`, 1))
	// MUTATION: no check — the edit shares the created body's version "", and
	// a late ack of the original takes the edit off the queue.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("refused; got %s", out)
	}
}

// A version id is random: an edit stamped with its clock is two
// versions waiting to collide, and is refused.
func TestEdit_refusesAClockForAVersion(t *testing.T) {
	edits()
	out := oh.RunMain(t, main, strings.Replace(edit, `"edit_nonce":"`+V+`"`, `"edit_nonce":"2026-10-21T12:00:00.000Z"`, 1))
	// MUTATION: any non-empty nonce accepted.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("refused; got %s", out)
	}
}

// An edit may name only the attachments its message holds.
func editNaming(id string) string {
	return strings.Replace(edit, `"sender_device_id"`,
		`"metadata":"{\"attachments\":[{\"attachment_id\":\"`+id+`\"}]}","sender_device_id"`, 1)
}

func TestEdit_refusesAnAttachmentItsMessageDoesNotHold(t *testing.T) {
	for _, c := range []struct{ name, claims string }{
		{"another message's", `[{"attachment_id":"att-1","message_id":"m-alice"}]`},
		{"no message's", `[]`},
	} {
		script(oh.NoRecord, standingDevice, `{"results":[{"rows":`+c.claims+`}]}`, entitled)
		out := oh.RunMain(t, main, editNaming("att-1"))
		// MUTATION: the claims check dropped.
		if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, `"retryable":false`) {
			t.Fatalf("%s: refused for good; got %s", c.name, out)
		}
		wroteNothing(t)
	}
}

func TestEdit_mayNameTheAttachmentsItsMessageHoldsAndReplacesTheMetadata(t *testing.T) {
	script(oh.NoRecord, standingDevice, `{"results":[{"rows":[{"attachment_id":"att-1","message_id":"m-1"}]}]}`, entitled)
	out := oh.RunMain(t, main, editNaming("att-1"))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("its own attachment is not refused; got %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE messages")
	if update := oh.SQLOf(ops, "UPDATE messages"); !strings.Contains(update, "metadata = ?") {
		t.Fatalf("an edit that sends metadata replaces it; got %s", update)
	}
}

// An edit that does not send metadata leaves it as it is: every edit used to
// write NULL, and every receiver dropped the message's reply, mentions and
// attachment descriptors with it.
func TestEdit_withoutMetadataKeepsTheMessagesOwn(t *testing.T) {
	// MUTATION: writing `metadata = ?` with the absent value clears it.
	edits()
	oh.RunMain(t, main, edit)
	update := oh.SQLOf(oh.CommitWith(t, "UPDATE messages"), "UPDATE messages")
	if strings.Contains(update, "metadata") {
		t.Fatalf("an edit without metadata must not write it; got %s", update)
	}
}
