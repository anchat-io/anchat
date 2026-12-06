//go:build !wasip1

// message.delete runs once, however often the outbox sends it: one commit holds the delete, its unpin, its
// event, its record and the feed copies it owes; it applies only to a message
// not deleted yet, and one deleted already is answered done; a delete found
// recorded is answered as it was — before the gates, so a caller no longer an
// admin still hears that a delete it landed was made.
//
// RULE FOR THIS FILE: every assertion traces to that contract or to a gate the
// delete had before it. The delete's own SQL is executed in
// tests/specs/message-delete-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const del = `{"message_id":"m-1","conversation_id":"c-1","deleted_at":"2026-10-20T12:00:00.000Z"}`

const finished = `[{"user_id":"user-1","is_active":1}]`

// Who is told of the delete of m-1: every accepted member, alice and the sender.
const entitled = `{"results":[{"rows":[{"user_id":"alice"},{"user_id":"user-1"}]}]}`

func decoded(t *testing.T) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(del), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// script: the caller, `record` for the record read, the owner read (`sender`),
// and who is told.
func script(record, sender string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, record, sender, oh.NothingOwed}
	oh.Host.BatchResults = []string{entitled}
	oh.Host.TxResults = []string{oh.TxAuto}
}

const own = `[{"sender_id":"user-1"}]`

func deletes() { script(oh.NoRecord, own) }

func wroteNothing(t *testing.T) {
	t.Helper()
	if w := oh.WriteTxs(t); len(w) != 0 {
		t.Fatalf("nothing may be written; wrote %v", w)
	}
}

func TestDelete_isOneCommitOfTheDeleteItsEventItsRecordAndItsCopies(t *testing.T) {
	deletes()

	out := oh.RunMain(t, main, del)

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"server_seq":9`) ||
		!strings.Contains(out, `"deleted_at":"2026-10-20T12:00:00.000Z"`) {
		t.Fatalf("the delete lands, answered at the seq its record holds; got %s", out)
	}
	// MUTATION: the feed copies appended after the commit — a crash after it
	// loses them, and the message comes back on those members' next login.
	ops := oh.CommitWith(t, "UPDATE messages", "DELETE FROM message_pins", "INSERT INTO events",
		"INSERT INTO idempotency_log", "INSERT INTO fanout_owed")
	key := oh.RecordKey("message.delete", "user-1", oh.RequestKey("m-1", "c-1", "2026-10-20T12:00:00.000Z"))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, key) {
		t.Fatalf("the record is the caller's own key for this delete; got %s", got)
	}
	// MUTATION: the event's time apart from the row's — one deletion at two times.
	if got := oh.ArgsOf(ops, "UPDATE messages") + oh.ArgsOf(ops, "INSERT INTO events"); strings.Count(got, "2026-10-20T12:00:00.000Z") != 2 {
		t.Fatalf("the row and the event carry the request's time; got %s", got)
	}
	// MUTATION: the conversation's wake published directly after the commit —
	// lost on a failure there, never sent again by a retry or the sweep.
	if !oh.HomeWakeOwed(ops, "conversation/c-1") {
		t.Fatalf("the commit owes the conversation its wake; got %v", ops)
	}
}

func TestDelete_isGuardedOnTheMessageNotDeletedYet(t *testing.T) {
	deletes()

	oh.RunMain(t, main, del)

	ops := oh.CommitWith(t, "UPDATE messages")
	// MUTATION: the guard dropped — a second deleter's time lands over the
	// first's, at a later seq every device takes.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO idempotency_log"), "deleted_at IS NULL") {
		t.Fatalf("the record holds whether the message still stood; got %s", oh.SQLOf(ops, "INSERT INTO idempotency_log"))
	}
	// MUTATION: the write or the unpin not held to the guard.
	for _, f := range []string{"UPDATE messages", "DELETE FROM message_pins"} {
		if !strings.Contains(oh.SQLOf(ops, f), "applied = 1") {
			t.Fatalf("%s is held to the guard; got %s", f, oh.SQLOf(ops, f))
		}
	}
}

// A deletion is told to every accepted member, read before anything is
// written.
func TestDelete_isOwedToEveryAcceptedMember(t *testing.T) {
	deletes()

	oh.RunMain(t, main, del)

	copies := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO fanout_owed"), "INSERT INTO fanout_owed")
	// MUTATION: every participant told.
	if !strings.Contains(copies, "user/alice/feed user/user-1/feed") || strings.Count(copies, "/feed") != 2 {
		t.Fatalf("owed to the accepted members' feeds only; got %s", copies)
	}
	if !strings.Contains(copies, "message.deleted") {
		t.Fatalf("each copy is the deletion; got %s", copies)
	}
}

func TestDelete_aMessageDeletedAlreadyIsAnsweredDoneAndAnnouncesNothing(t *testing.T) {
	deletes()
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	out := oh.RunMain(t, main, del)

	// MUTATION: the refusal answered as an error — the outbox marks failed a
	// delete of a message that is gone either way.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"already_deleted":true`) {
		t.Fatalf("a message deleted already is answered done; got %s", out)
	}
	if strings.Contains(out, "server_seq") {
		t.Fatalf("this write allocated no seq, and says none; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced; got %v", oh.Host.Publishes)
	}
}

func TestDelete_aDeleteMadeAlreadyIsAnsweredAsItWasBeforeTheGates(t *testing.T) {
	// Landed, the ack lost, and the caller is no longer an admin of the
	// conversation; it retried. Not the sender's message.
	script(oh.RecordedRow(t, decoded(t), true, 4,
		`{"result":{"message_id":"m-1","deleted_at":"2026-10-20T12:00:00.000Z","server_seq":4}}`),
		`[{"sender_id":"user-9"}]`)

	out := oh.RunMain(t, main, del)

	// MUTATION: the record read after the admin gate — a landed delete
	// answered AUTH_FORBIDDEN.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it was; got %s", out)
	}
	wroteNothing(t)
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay announces nothing; got %v", oh.Host.Publishes)
	}
}

func TestDelete_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	other := decoded(t)
	other.MessageID = "m-other"
	script(oh.RecordedRow(t, other, true, 4, `{"result":{"server_seq":4}}`), own)

	out := oh.RunMain(t, main, del)

	// MUTATION: the digest not compared.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "request_key_reused") {
		t.Fatalf("refused; got %s", out)
	}
	wroteNothing(t)
}

func TestDelete_aRecordThatCouldNotBeReadIsRetryableAndWritesNothing(t *testing.T) {
	script(``, own)

	out := oh.RunMain(t, main, del)

	// MUTATION: a failed read taken for "not made" — the delete runs again.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("refused retryably; got %s", out)
	}
	wroteNothing(t)
}

func TestDelete_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	deletes()
	oh.Host.TxResults = nil

	out := oh.RunMain(t, main, del)

	if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("a failed commit is retried; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing announced; got %v", oh.Host.Publishes)
	}
}

func TestDelete_onlyTheSenderOrAnAdminDeletes(t *testing.T) {
	script(oh.NoRecord, `[{"sender_id":"user-9"}]`)
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `[{"sender_id":"user-9"}]`, `[]`} // not an admin

	out := oh.RunMain(t, main, del)

	// MUTATION: the gate dropped — anyone deletes anyone's message.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("refused; got %s", out)
	}
	wroteNothing(t)

	script(oh.NoRecord, `[{"sender_id":"user-9"}]`)
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `[{"sender_id":"user-9"}]`, `[{"role":"ADMIN"}]`, oh.NothingOwed}
	if out := oh.RunMain(t, main, del); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("an admin deletes a member's message; got %s", out)
	}

	script(oh.NoRecord, `[]`)
	if out := oh.RunMain(t, main, del); !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("a message not found is said; got %s", out)
	}
	wroteNothing(t)
}

func TestDelete_aFailedReadOfWhoIsToldWritesNothing(t *testing.T) {
	deletes()
	oh.Host.BatchResults = []string{`{"error":"boom"}`}

	out := oh.RunMain(t, main, del)

	// MUTATION: the read's failure ignored — deleted, and members never told.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("refused retryably; got %s", out)
	}
	wroteNothing(t)
}

// In a room the right to delete another member's message is the
// member's right in the GROUP. The admin read this function makes is IsAdmin's
// one statement — executed on real rows in tests/specs/is-admin-sql.test.ts,
// where a member demoted in the group is no admin of its rooms whatever an old
// room row says — asked of the room the message is in; a read answering no row
// refuses the delete and writes nothing.
func TestDelete_aMemberDemotedInTheGroupCannotDeleteInItsRoom(t *testing.T) {
	script(oh.NoRecord, `[{"sender_id":"user-9"}]`)
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `[{"sender_id":"user-9"}]`, `[]`}

	out := oh.RunMain(t, main, del)

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("a demoted admin deletes nobody's message but their own; got %s", out)
	}
	wroteNothing(t)
	// MUTATION: the room's own row read as well (the statement IsAdmin used to
	// hold) — the governing conversation's row is the only one.
	oh.HeldIsAdminRead(t, "user-1", "c-1")
}
