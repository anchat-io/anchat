//go:build !wasip1

// message.create runs once, however often the outbox sends it: one commit holds the message, its event, its
// record and every copy it owes; a send found recorded is answered as it was —
// before every gate, so a sender or a device removed since still hears that a
// message it landed was delivered.
//
// RULE FOR THIS FILE: every assertion traces to that contract or to a gate the
// send had before it. The send's own SQL — the row, the copies, the push wake
// and the answer built from the row — is executed in
// tests/specs/message-create-sql.test.ts.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const send = `{"message_id":"m-1","conversation_id":"c-1","sender_id":"user-1",` +
	`"encrypted_content":"AAAA","encryption_version":4,"sent_at":"2026-09-24T12:00:00.000Z",` +
	`"sender_device_id":"ios-b","version_id":"0123456789abcdef0123456789abcdef"}`

// decoded is a send as main decodes it, defaults applied.
func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	if r.ContentType == "" {
		r.ContentType = "TEXT"
	}
	return r
}

// claims: who already holds the attachment ids the message names. Reset by
// every script; a test that needs a holder sets it before scripting.
var claims = `[]`

// mayNotPost: the read-only room read — a row when the sender may not post
// here. The last read of the batch. Reset by every script.
var mayNotPost = `[]`

// batchWith scripts the pre-commit batch, in its order: auth, participant,
// participants, then the sending device's standing (its credential, the
// revocation record, the latest roster, its join request, its session's
// binding), then the claims, then whether the sender may not post here.
func batchWith(participant, credential, revoked string) {
	defer func() { claims, mayNotPost = `[]`, `[]` }()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.BatchResults = []string{`{"results":[` +
		`{"rows":[{"wallet_id":"w-1","is_active":1}]},` +
		`{"rows":` + participant + `},` +
		`{"rows":[{"user_id":"user-1"},{"user_id":"user-2"}]},` +
		`{"rows":` + credential + `},` +
		`{"rows":` + revoked + `},` +
		`{"rows":[]},` +
		`{"rows":[]},` +
		oh.BoundToTheCaller + `,` +
		`{"rows":` + claims + `},` +
		`{"rows":` + mayNotPost + `}` +
		`]}`}
}

const member = `[{"c":1}]`

// standing: a member sending from a device that stands. removed: from one the
// account removed.
func standing() { batchWith(member, `[{"device_id":"ios-b","lapsed":0}]`, `[]`) }
func removed()  { batchWith(member, `[]`, `[{"device_id":"ios-b"}]`) }

// sends scripts a send that reaches its commit: nothing recorded.
func sends() {
	standing()
	oh.Host.QueryResults = []string{oh.NoRecord, oh.NothingOwed}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func storedNothing(t *testing.T) {
	t.Helper()
	if w := oh.WriteTxs(t); len(w) != 0 {
		t.Fatalf("nothing may be written; wrote %v", w)
	}
}

// failedAt is a commit the host rolled back at statement i on a constraint.
func failedAt(i int) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "UNIQUE constraint failed", "code": "CONSTRAINT_VIOLATION"}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}

// indexOf is where the statement holding `fragment` stands in the send's
// commit for `body`, found by committing it once.
func indexOf(t *testing.T, body, fragment string) int {
	t.Helper()
	sends()
	oh.RunMain(t, main, body)
	for i, op := range oh.CommitWith(t, "INSERT INTO messages") {
		if strings.Contains(op.SQL, fragment) {
			return i
		}
	}
	t.Fatalf("no %q in the commit", fragment)
	return -1
}

func TestCreate_isOneCommitOfTheMessageItsEventItsRecordAndWhatItOwes(t *testing.T) {
	sends()

	out := oh.RunMain(t, main, send)

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"server_seq":9`) {
		t.Fatalf("the send lands, answered at the seq its record holds; got %s", out)
	}
	// MUTATION: the feed copies delivered after the commit and not recorded as
	// owed — a crash after the commit costs every member their copy for good.
	ops := oh.CommitWith(t, "INSERT INTO messages", "INSERT INTO events", "INSERT INTO idempotency_log",
		"INSERT INTO fanout_owed", "INSERT INTO message_receipts")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("message.create", "user-1", "m-1")) {
		t.Fatalf("the record is the sender's own key for this message, got %s", got)
	}
	// MUTATION: the insert keeps ON CONFLICT DO NOTHING — an id another
	// message holds commits nothing of the message and announces it anyway.
	if insert := oh.SQLOf(ops, "INSERT INTO messages"); strings.Contains(insert, "ON CONFLICT") {
		t.Fatalf("the message's id is inserted plainly; got %s", insert)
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

func TestCreate_owesEveryAcceptedMembersFeedTheMessageAtItsOwnSeqs(t *testing.T) {
	sends()

	oh.RunMain(t, main, send)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed")
	var feeds oh.TxOp
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && strings.Contains(op.SQL, "conversation_participants") {
			feeds = op
		}
	}
	// MUTATION: the copies owed to every participant — an invitee still
	// pending gets the message.
	if !strings.Contains(feeds.SQL, "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") ||
		!strings.Contains(feeds.SQL, "left_at IS NULL") {
		t.Fatalf("the feed copies go to the accepted members still in it; got %s", feeds.SQL)
	}
	// MUTATION: a copy stamped with neither seq — a receiver reading its feed
	// files the message at its feed's seq, not the conversation's.
	if !strings.Contains(feeds.SQL, "'$.server_seq'") || !strings.Contains(feeds.SQL, "'$.created_seq'") {
		t.Fatalf("each copy carries the message's server_seq and created_seq; got %s", feeds.SQL)
	}
	args := fmt.Sprint(feeds.Args)
	for _, must := range []string{"message.notice", "conversation/c-1"} {
		if !strings.Contains(args, must) {
			t.Fatalf("the copy is a notice stamped from the conversation's seq (%s); got %s", must, args)
		}
	}
	// MUTATION: the full message back on the feeds — the body N+1
	// times in the events log, and downloaded again from the owed queue.
	if strings.Contains(args, "AAAA") || strings.Contains(feeds.SQL, "encrypted_content") ||
		strings.Contains(feeds.SQL, "metadata") || strings.Contains(args, "message.new") {
		t.Fatalf("a feed copy carries no body; got %s / %s", feeds.SQL, args)
	}
	if !strings.Contains(feeds.SQL, oh.MessageNoticeJSON("m", "c")) {
		t.Fatalf("the feed copy is the notice built from the row; got %s", feeds.SQL)
	}
	if ev := oh.SQLOf(ops, "INSERT INTO events"); !strings.Contains(ev, "'$.created_seq'") {
		t.Fatalf("the conversation's own event says where the message stands; got %s", ev)
	}
}

func TestCreate_thePushTriggerIsPublishedOnceAndNeverAppended(t *testing.T) {
	sends()

	oh.RunMain(t, main, send)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed")
	// MUTATION: `messages:new` appended to the events log as before — a log
	// nobody reads, written on every message.
	if strings.Contains(oh.ArgsOf(ops, "INSERT INTO events"), "messages:new") {
		t.Fatalf("nothing is appended to the push topic; events %s", oh.ArgsOf(ops, "INSERT INTO events"))
	}
	var push oh.TxOp
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && strings.Contains(op.SQL, "messages:new") {
			push = op
		}
	}
	// MUTATION: the trigger owed as an event — delivered at most once only as
	// a publish; as an event it is appended and woken, and the push handler
	// that reads the published wake gets none.
	if push.SQL == "" || !strings.Contains(fmt.Sprint(push.Args), "publish") {
		t.Fatalf("the push trigger is owed once as a publish; got %v", push)
	}
}

func TestCreate_theAnswerIsBuiltFromTheRowTheCommitWrote(t *testing.T) {
	sends()

	oh.RunMain(t, main, send)

	ops := oh.CommitWith(t, "UPDATE idempotency_log SET answer")
	answer := oh.SQLOf(ops, "UPDATE idempotency_log SET answer")
	// MUTATION: created_seq left out of the answer — the outbox settles the
	// bubble with no place in its conversation (markSent), and "Seen by"
	// compares against nothing until the echo arrives.
	for _, must := range []string{"'server_seq', m.server_seq", "'created_seq', m.created_seq", "'server_timestamp', ?"} {
		if !strings.Contains(answer, must) {
			t.Fatalf("the answer carries %s from the row; got %s", must, answer)
		}
	}
	if got := oh.ArgsOf(ops, "UPDATE idempotency_log SET answer"); !strings.Contains(got, "m-1") {
		t.Fatalf("the answer is this message's; args %s", got)
	}
}

func TestCreate_aSendMadeAlreadyIsAnsweredAsItWasBeforeEveryGate(t *testing.T) {
	// The message landed, the ack was lost, the device was removed and the
	// sender left the conversation; it retried. It must hear "delivered", or
	// it marks a delivered message failed.
	batchWith(`[]`, `[]`, `[{"device_id":"ios-b"}]`)
	oh.Host.QueryResults = []string{
		oh.RecordedRow(t, decoded(t, send).digested(), true, 4,
			`{"result":{"message_id":"m-1","server_seq":4,"created_seq":4,"server_timestamp":1}}`),
		oh.NothingOwed,
	}

	out := oh.RunMain(t, main, send)

	// MUTATION: the record read after the membership or the device gate — a
	// landed message answered AUTH_FORBIDDEN or DEVICE_REVOKED.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"created_seq":4`) {
		t.Fatalf("a landed message is answered as it was; got %s", out)
	}
	storedNothing(t)
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay wakes nothing; got %v", oh.Host.Publishes)
	}
}

func TestCreate_aSendFromAnotherDeviceOfTheSameInstallIsTheSameSend(t *testing.T) {
	// The outbox stamps the device at each send: an install that provisioned
	// between two sends names a device the second time.
	standing()
	first := decoded(t, strings.Replace(send, `"sender_device_id":"ios-b"`, `"sender_device_id":""`, 1))
	oh.Host.QueryResults = []string{
		oh.RecordedRow(t, first.digested(), true, 4, `{"result":{"message_id":"m-1","server_seq":4}}`),
		oh.NothingOwed,
	}

	out := oh.RunMain(t, main, send)

	// MUTATION: the device digested — the same send refused as another request.
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("the same send from the provisioned device is answered as made; got %s", out)
	}
}

func TestCreate_anotherMessageUnderTheSameIdIsAConflict(t *testing.T) {
	standing()
	other := decoded(t, strings.Replace(send, `"conversation_id":"c-1"`, `"conversation_id":"c-other"`, 1))
	oh.Host.QueryResults = []string{
		oh.RecordedRow(t, other.digested(), true, 3, `{"result":{"message_id":"m-1","server_seq":3}}`)}

	out := oh.RunMain(t, main, send)

	// MUTATION: the digest not compared — an id reused in another
	// conversation is answered "delivered" with that one's position, and the
	// new message is never stored.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "request_key_reused") {
		t.Fatalf("another message under a recorded id is refused; got %s", out)
	}
	storedNothing(t)
}

func TestCreate_anIdAnotherSenderHoldsIsTakenAndWritesNothing(t *testing.T) {
	// An id another message holds — another sender's,
	// or one whose record aged out — must never go out again with this
	// request's content: devices merging by id would overwrite the original.
	at := indexOf(t, send, "INSERT INTO messages")
	sends()
	oh.Host.TxResults = []string{failedAt(at)}

	out := oh.RunMain(t, main, send)

	// MUTATION: the commit's constraint at the message's insert answered as
	// a storage error — the outbox retries a message that can never land.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, `"reason":"taken"`) ||
		!strings.Contains(out, `"retryable":false`) {
		t.Fatalf("a taken id is refused for good; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced; got %v", oh.Host.Publishes)
	}
}

func TestCreate_aClaimTakenMeanwhileIsRefusedAsTheReadWouldHave(t *testing.T) {
	body := withAttachments(twoFiles)
	at := indexOf(t, body, "INSERT INTO attachment_claims")
	sends()
	oh.Host.TxResults = []string{failedAt(at + 1)} // the second id

	out := oh.RunMain(t, main, body)

	// MUTATION: Taken removed — a claim lost in the commit answered `taken`,
	// another fact's name for the same refusal.
	if !strings.Contains(out, "attachment id already in use") || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("an id another message took meanwhile is that refusal; got %s", out)
	}
}

func TestCreate_aRecordThatCouldNotBeReadIsRetryableAndWritesNothing(t *testing.T) {
	standing()
	// The record read: no answer from the host.

	out := oh.RunMain(t, main, send)

	// MUTATION: a failed read taken for "not made" — the message sent again.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("an unreadable record is retried; got %s", out)
	}
	storedNothing(t)
}

func TestCreate_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	sends()
	oh.Host.TxResults = nil // the commit: no answer from the host

	out := oh.RunMain(t, main, send)

	if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("a failed commit is retried; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced for a send that did not commit; got %v", oh.Host.Publishes)
	}
}

// An account whose signup never finished sends nothing.
func TestCreate_refusesAnAccountThatNeverFinishedSignup(t *testing.T) {
	standing()
	oh.Host.BatchResults[0] = strings.Replace(oh.Host.BatchResults[0],
		`{"wallet_id":"w-1","is_active":1}`, `{"wallet_id":"w-1","is_active":0}`, 1)
	out := oh.RunMain(t, main, send)
	// MUTATION: the batch's identity read without is_active — an unfinished
	// account sends messages.
	if !strings.Contains(out, `"reason":"account_unfinished"`) {
		t.Fatalf("want account_unfinished; got %s", out)
	}
	storedNothing(t)
}

func TestCreate_refusesANonMember(t *testing.T) {
	batchWith(`[]`, `[{"device_id":"ios-b","lapsed":0}]`, `[]`)
	oh.Host.QueryResults = []string{oh.NoRecord}
	out := oh.RunMain(t, main, send)
	// MUTATION: the membership gate dropped. The client leaves the
	// conversation on exactly this message (useOutboxFailureHandler).
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, "not a participant") {
		t.Fatalf("a non-member is refused; got %s", out)
	}
	storedNothing(t)
}

func TestCreate_refusesARemovedDeviceAndStoresNothing(t *testing.T) {
	removed()
	oh.Host.QueryResults = []string{oh.NoRecord}
	out := oh.RunMain(t, main, send)
	// MUTATION: the device gate dropped.
	if !strings.Contains(out, `"DEVICE_REVOKED"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("a removed device must be refused for good; got %s", out)
	}
	storedNothing(t)
}

func TestCreate_refusesADeviceNamedByASessionItIsNotBoundTo(t *testing.T) {
	// A phone the account removed, its session still good at the gateway,
	// names ios-b — a device that stands, bound to another phone's session.
	standing()
	oh.Host.CallerDeviceID = "did-of-the-removed-phone"
	oh.Host.QueryResults = []string{oh.NoRecord}
	out := oh.RunMain(t, main, send)
	// MUTATION: oh.DeviceStandingQueries again — the device it names stands,
	// and the removed phone sends as it. Retryable for the device itself,
	// which binds this session again with its key; the removed phone has none.
	if !strings.Contains(out, `"DEVICE_SESSION_MISMATCH"`) {
		t.Fatalf("a session that is not the device it names is refused; got %s", out)
	}
	storedNothing(t)
}

func TestCreate_requiresTheSendingDevice(t *testing.T) {
	standing()
	out := oh.RunMain(t, main, strings.Replace(send, `,"sender_device_id":"ios-b"`, "", 1))
	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("a message that does not say which device sealed it is refused; got %s", out)
	}
}

func TestCreate_refusesAMessageDatedFarAhead(t *testing.T) {
	// A `sent_at` in the year 9999 would be the newest
	// message in its conversation for good, and every reader's cursor would
	// stop on it.
	standing()
	out := oh.RunMain(t, main, strings.Replace(send, "2026-09-24T12:00:00.000Z", "9999-12-31T23:59:59.999Z", 1))
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("a message dated far ahead is refused for good; got %s", out)
	}
	storedNothing(t)
}

// No DM rule rides the send: no person's block is read, no
// request status asked (a DM has no server row; its messages are deposits). The guard is the membership alone, read in the commit at the
// record — never by a read before it. What the SQL does with the guard is
// executed in tests/specs/message-create-sql.test.ts.
func TestCreate_theGuardIsTheMembershipReadInTheCommit(t *testing.T) {
	sends()
	oh.RunMain(t, main, send)

	ops := oh.CommitWith(t, "INSERT INTO messages", "INSERT INTO idempotency_log")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the request rule or a block brought back — a DM's state judged
	// on a server that holds none.
	for _, gone := range []string{"PENDING_ACCEPTANCE", "conversation_type", "user_blocks"} {
		if strings.Contains(record, gone) {
			t.Fatalf("the record's insert names %q; got %s", gone, record)
		}
	}
	if !oh.HoldsCond(ops, oh.MemberStands("c-1", "user-1")) {
		t.Fatalf("the record's insert holds the membership; got %s", record)
	}
	// MUTATION: a statement of the change without `applied` — a refused send
	// leaves its row, its receipt or its claims behind.
	for _, fragment := range []string{
		"INSERT INTO messages", "UPDATE conversations", "INSERT INTO message_receipts",
	} {
		if !strings.Contains(oh.SQLOf(ops, fragment), "FROM idempotency_log WHERE key = ? AND applied = 1") {
			t.Fatalf("%s is held to the guard; got %s", fragment, oh.SQLOf(ops, fragment))
		}
	}
	// MUTATION: the conversation's type read again before the commit — the
	// read of a DM gate that no longer exists.
	if strings.Contains(oh.Host.TxOps[0], "SELECT conversation_type FROM conversations") {
		t.Fatalf("the pre-commit batch asks nothing of the conversation's type; got %s", oh.Host.TxOps[0])
	}
	// MUTATION: a block read through the query path — a person's block is the
	// blocker's own record.
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "user_blocks") {
			t.Fatalf("no block is read; got %s", q.Query)
		}
	}
}

// A member removed between the read and the commit is refused by the guard, by
// name.
func TestCreate_aMemberRemovedBeforeTheCommitIsRefusedByName(t *testing.T) {
	sends()
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	out := oh.RunMain(t, main, send)

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("a send the guard refused is refused for good; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced for a refused send; got %v", oh.Host.Publishes)
	}
}

func TestCreate_aRefusalMadeAlreadyIsAnsweredAsItWas(t *testing.T) {
	// The first run refused, the ack was lost, the sender was let back in, and
	// the outbox sent it again: the same id meets the same refusal.
	batchWith(member, `[{"device_id":"ios-b","lapsed":0}]`, `[]`)
	oh.Host.QueryResults = []string{
		oh.RecordedRow(t, decoded(t, send).digested(), false, 0,
			`{"result":null,"error":{"code":"AUTH_FORBIDDEN","message":"not_a_participant","details":{"reason":"not_a_participant"}}}`),
		oh.NothingOwed,
	}

	out := oh.RunMain(t, main, send)

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, "not_a_participant") {
		t.Fatalf("the recorded refusal, again; got %s", out)
	}
	storedNothing(t)
}

// The attachment ids a message names are claimed for it in the commit
// that stores it, and an id another message holds is refused.
func withAttachments(attachments string) string {
	return strings.Replace(send, `"sender_device_id"`,
		`"metadata":"{\"attachments\":`+attachments+`}","sender_device_id"`, 1)
}

const twoFiles = `[{\"attachment_id\":\"att-1\",\"encrypted_file_url\":\"0123456789abcdef0123456789abcdef\",\"thumbnail_url\":\"fedcba9876543210fedcba9876543210\"},` +
	`{\"attachment_id\":\"att-2\",\"encrypted_file_url\":\"11112222333344445555666677778888\"}]`

func TestCreate_claimsItsAttachmentIdsWithTheMessage(t *testing.T) {
	sends()

	out := oh.RunMain(t, main, withAttachments(twoFiles))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the message is stored; got %s", out)
	}
	if read := oh.Host.TxOps[0]; !strings.Contains(read, "FROM attachment_claims") ||
		!strings.Contains(read, `"att-1","att-2"`) {
		t.Fatalf("who holds the ids is read in the pre-write batch; got %s", read)
	}
	ops := oh.CommitWith(t, "INSERT INTO messages", "INSERT INTO attachment_claims")
	var claimed []string
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO attachment_claims") {
			// MUTATION: a claim not held to the guard — a refused send claims the ids it names. The last arg is the key.
			if !strings.Contains(op.SQL, "FROM idempotency_log WHERE key = ? AND applied = 1") {
				t.Fatalf("a claim is held to the guard; got %s", op.SQL)
			}
			claimed = append(claimed, fmt.Sprint(op.Args[:3]))
		}
	}
	// MUTATION: the claims left out of the message's commit.
	if strings.Join(claimed, " ") != "[att-1 m-1 c-1] [att-2 m-1 c-1]" {
		t.Fatalf("each id is claimed for this message, in its commit; got %v", claimed)
	}
	var files []string
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO attachment_files") {
			if !strings.Contains(op.SQL, "FROM idempotency_log WHERE key = ? AND applied = 1") {
				t.Fatalf("a file claim is held to the guard; got %s", op.SQL)
			}
			files = append(files, fmt.Sprint(op.Args[:4]))
		}
	}
	// MUTATION: the files unclaimed — any account names the sender's file as
	// its own attachment's and releases it.
	if strings.Join(files, " ") != "[0123456789abcdef0123456789abcdef att-1 m-1 file] "+
		"[fedcba9876543210fedcba9876543210 att-1 m-1 thumbnail] "+
		"[11112222333344445555666677778888 att-2 m-1 file]" {
		t.Fatalf("each file and thumbnail claimed for this message, in its commit; got %v", files)
	}
}

func TestCreate_anAttachmentNamingNoStoredFileIsRefused(t *testing.T) {
	// MUTATION: a content id (an upload of the old kind, which nothing can read
	// or delete any more) or an `ipfs://` spelling accepted as a stored file.
	for _, file := range []string{"x?immediate=true", "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ",
		"ipfs://0123456789abcdef0123456789abcdef"} {
		sends()
		out := oh.RunMain(t, main, withAttachments(`[{\"attachment_id\":\"att-1\",\"encrypted_file_url\":\"`+file+`\"}]`))
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s refused before anything; got %s", file, out)
		}
	}
}

func TestCreate_refusesAnAttachmentIdAnotherMessageHolds(t *testing.T) {
	claims = `[{"attachment_id":"att-2","message_id":"m-alice"}]`
	standing()
	oh.Host.QueryResults = []string{oh.NoRecord}

	out := oh.RunMain(t, main, withAttachments(twoFiles))
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("an id another message holds is refused for good; got %s", out)
	}
	storedNothing(t)
}

func TestCreate_refusesAttachmentIdsItCannotClaim(t *testing.T) {
	for _, c := range []struct{ name, attachments string }{
		{"an id that is not a string", `[{\"attachment_id\":5}]`},
		{"the same id twice", `[{\"attachment_id\":\"att-1\"},{\"attachment_id\":\"att-1\"}]`},
		{"attachments that are not a list", `{\"attachment_id\":\"att-1\"}`},
	} {
		standing()
		out := oh.RunMain(t, main, withAttachments(c.attachments))
		if !strings.Contains(out, `"VALIDATION_FAILED"`) {
			t.Fatalf("%s: refused; got %s", c.name, out)
		}
		if len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused before anything is read or written; ops: %v", c.name, oh.Host.TxOps)
		}
	}
}

func TestCreate_aClaimsReadThatFailedIsNotNobodyHoldsThem(t *testing.T) {
	// MUTATION: dropping the error check reads a failed read as "free".
	standing()
	oh.Host.BatchResults = []string{strings.Replace(oh.Host.BatchResults[0],
		`{"rows":[]},{"rows":[]}]}`, `{"rows":[],"error":"read failed"},{"rows":[]}]}`, 1)}
	oh.Host.QueryResults = []string{oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, withAttachments(twoFiles))
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) ||
		!strings.Contains(out, "attachment ids") {
		t.Fatalf("a failed claims read is said, and retried; got %s", out)
	}
	storedNothing(t)
}

// The version is the sender's own id, required and well formed.
func TestCreate_refusesAMissingOrClockVersion(t *testing.T) {
	for _, bad := range []string{`""`, `"2026-10-21T12:00:00.000Z"`, `"0123456789ABCDEF0123456789ABCDEF"`} {
		out := oh.RunMain(t, main, strings.Replace(send, `"version_id":"0123456789abcdef0123456789abcdef"`, `"version_id":`+bad, 1))
		// MUTATION: no check — a body bound to nothing, or to a clock, is stored.
		if !strings.Contains(out, `"VALIDATION_FAILED"`) {
			t.Fatalf("version %s refused; got %s", bad, out)
		}
	}
}

// The row records the version, the device that sealed it, and when the message
// was made — what a retry request is routed and entitled by.
func TestCreate_recordsTheVersionAndWhoSealedIt(t *testing.T) {
	sends()
	out := oh.RunMain(t, main, send)
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("stored; got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO messages")
	insert := oh.SQLOf(ops, "INSERT INTO messages") + oh.ArgsOf(ops, "INSERT INTO messages")
	// MUTATION: any of the three left out of the row.
	for _, must := range []string{"version_id", "sealed_by_device_id", "created_ms", "0123456789abcdef0123456789abcdef", "ios-b"} {
		if !strings.Contains(insert, must) {
			t.Fatalf("the row must carry %s; the insert is %s", must, insert)
		}
	}
}

// No file a message names is an avatar file, by shape since
// migration 0309: the files are stored file ids, an avatar is a content id, so
// the commit holds no avatar check to make.
func TestCreate_theCommitReadsNoAvatarForItsFiles(t *testing.T) {
	sends()
	oh.RunMain(t, main, withAttachments(twoFiles))
	for _, op := range oh.CommitWith(t, "INSERT INTO attachment_files") {
		if strings.Contains(op.SQL, "avatar_files") {
			t.Fatalf("no avatar check is left: %s", op.SQL)
		}
	}
}
