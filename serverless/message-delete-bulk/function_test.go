//go:build !wasip1

// message.delete-bulk runs once, however often the outbox sends it: one commit holds the deletion, its
// unpins, its event, its record and one feed copy a member, each telling that
// member of every message deleted; it applies only
// to messages not deleted yet; and a deletion found recorded is answered as it
// was — the same lists, so a retry never makes the client restore what the
// first answer said was deleted.
//
// RULE FOR THIS FILE: every assertion traces to that contract or to a gate the
// deletion had before it. Its own SQL — the rows it stamped, each member's
// own subset — is executed in tests/specs/message-delete-bulk-sql.test.ts.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const bulk = `{"request_id":"r-1","conversation_id":"c-1","message_ids":["m2","m1","m3"],` +
	`"deleted_at":"2026-10-20T12:00:00.000Z"}`

const finished = `[{"user_id":"user-1","is_active":1}]`

// Who is told: every accepted member, each of every message deleted.
const entitled = `{"results":[{"rows":[` +
	`{"user_id":"alice"},` +
	`{"user_id":"bob"}]}]}`

// eligible: m1 and m2 may be deleted; m3 is gone already.
const eligible = `{"results":[{"rows":[{"message_id":"m1"},{"message_id":"m2"}]},{"rows":[{"message_id":"m3"}]}]}`

// digested is the request as its record digests it: its ids in their order.
func digested(t *testing.T) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(bulk), &r); err != nil {
		t.Fatal(err)
	}
	r.MessageIDs = []string{"m1", "m2", "m3"}
	return r
}

// script: the caller, `record` for the record read, the admin read, and the
// batches — what may be deleted and what is gone, then who is told.
func script(record string, batches ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, record, `[{"role":"OWNER"}]`, oh.NothingOwed}
	oh.Host.BatchResults = batches
	oh.Host.TxResults = []string{oh.TxAuto}
}

func deletes() { script(oh.NoRecord, eligible, entitled) }

func wroteNothing(t *testing.T) {
	t.Helper()
	if w := oh.WriteTxs(t); len(w) != 0 {
		t.Fatalf("nothing may be written; wrote %v", w)
	}
}

func TestBulkDelete_isOneCommitOfTheDeletionItsEventItsRecordAndItsCopies(t *testing.T) {
	deletes()

	out := oh.RunMain(t, main, bulk)

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"server_seq":9`) ||
		!strings.Contains(out, `"deleted":["m1","m2"]`) || !strings.Contains(out, `"already_deleted":["m3"]`) {
		t.Fatalf("the deletion lands, saying what it deleted and what was gone; got %s", out)
	}
	// MUTATION: the copies told after the commit — a crash after it, and a
	// member's deleted messages reappear on their next login.
	ops := oh.CommitWith(t, "UPDATE messages", "DELETE FROM message_pins", "INSERT INTO events",
		"INSERT INTO idempotency_log", "INSERT INTO fanout_owed")
	key := oh.RecordKey("message.delete-bulk", "user-1", oh.RequestKey("r-1", "c-1", "m1", "m2", "m3"))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, key) {
		t.Fatalf("the record is the caller's own key, naming every message; got %s", got)
	}
	// MUTATION: the event's time from the server's clock — one deletion at
	// two times.
	if got := oh.ArgsOf(ops, "INSERT INTO events"); !strings.Contains(got, "2026-10-20T12:00:00.000Z") {
		t.Fatalf("the event carries the request's time, the row's; got %s", got)
	}
	if len(oh.WriteTxs(t)) != 1 {
		t.Fatalf("one commit; got %v", oh.WriteTxs(t))
	}
	// MUTATION: the conversation's wake published directly after the commit —
	// lost on a failure there, never sent again by a retry or the sweep.
	if !oh.HomeWakeOwed(ops, "conversation/c-1") ||
		!strings.Contains(oh.ArgsOf(ops, "SELECT ?, ?, ?, 'wake'"), `{"conversation_id":"c-1"}`) {
		t.Fatalf("the commit owes the conversation one wake, carrying ids so the client pulls the event; got %v", ops)
	}
}

func TestBulkDelete_owesEachMemberOneCopyOfTheirOwnMessages(t *testing.T) {
	deletes()

	oh.RunMain(t, main, bulk)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed")
	var copies []oh.TxOp
	for _, op := range ops {
		// The conversation's own wake (oh.HomeWakeOwed) and the erase kick are not a member's copy.
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && !strings.Contains(op.SQL, "SELECT ?, ?, ?, 'wake'") &&
			!strings.Contains(fmt.Sprint(op.Args), oh.EraseKickTopic) {
			copies = append(copies, op)
		}
	}
	// MUTATION: a statement a member — a commit that grows with the group.
	if len(copies) != 1 {
		t.Fatalf("one statement for every member's copy; got %d", len(copies))
	}
	// MUTATION: a member left out of the list - never told of the deletion.
	args := strings.Join(strings.Fields(oh.ArgsOf(ops, "INSERT INTO fanout_owed")), " ")
	if !strings.Contains(args, `{"alice":["m1","m2"],"bob":["m1","m2"]}`) {
		t.Fatalf("each accepted member's copy names every message deleted; got %s", args)
	}
	if !strings.Contains(copies[0].SQL, "json_each(e.value)") {
		t.Fatalf("each copy names the member's own messages; got %s", copies[0].SQL)
	}
}

func TestBulkDelete_isGuardedOnAMessageStillStanding(t *testing.T) {
	deletes()

	oh.RunMain(t, main, bulk)

	ops := oh.CommitWith(t, "UPDATE messages")
	// MUTATION: the guard dropped — a deletion of messages gone already is
	// announced again at a later seq.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO idempotency_log"), "deleted_at IS NULL") {
		t.Fatalf("the record holds whether a message still stood; got %s", oh.SQLOf(ops, "INSERT INTO idempotency_log"))
	}
	for _, f := range []string{"UPDATE messages", "DELETE FROM message_pins"} {
		if !strings.Contains(oh.SQLOf(ops, f), "applied = 1") {
			t.Fatalf("%s is held to the guard; got %s", f, oh.SQLOf(ops, f))
		}
	}
}

func TestBulkDelete_messagesAllDeletedFirstByAnotherAreAnsweredAsGoneAndNotAnnounced(t *testing.T) {
	deletes()
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	out := oh.RunMain(t, main, bulk)

	// MUTATION: the refusal answered with them deleted by this request —
	// harmless here; answered as an error, the client restores messages gone
	// for everybody.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"deleted":[]`) ||
		!strings.Contains(out, `"already_deleted":["m3","m1","m2"]`) {
		t.Fatalf("every one is answered gone; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced; got %v", oh.Host.Publishes)
	}
}

func TestBulkDelete_aDeletionMadeAlreadyIsAnsweredAsItWas(t *testing.T) {
	// The messages are gone now, so the eligibility read would refuse it.
	script(oh.RecordedRow(t, digested(t), true, 4,
		`{"result":{"deleted":["m1","m2"],"already_deleted":["m3"],"server_seq":4,"server_timestamp":1}}`))

	out := oh.RunMain(t, main, bulk)

	// MUTATION: the record read after the eligibility read — a landed
	// deletion refused NOT_FOUND, and its messages restored by the client.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"deleted":["m1","m2"]`) ||
		!strings.Contains(out, `"already_deleted":["m3"]`) {
		t.Fatalf("a replay is answered with the lists it was first given; got %s", out)
	}
	wroteNothing(t)
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay announces nothing; got %v", oh.Host.Publishes)
	}
}

func TestBulkDelete_theKeyAndDigestAreTheSameWhateverOrderTheMessagesAreNamedIn(t *testing.T) {
	script(oh.RecordedRow(t, digested(t), true, 4, `{"result":{"deleted":["m1","m2"],"already_deleted":[],"server_seq":4}}`))

	out := oh.RunMain(t, main, strings.Replace(bulk, `["m2","m1","m3"]`, `["m3","m1","m2"]`, 1))

	// MUTATION: the ids digested unsorted — one request refused as another.
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("the same request in another order is the same request; got %s", out)
	}
	if !strings.Contains(oh.Host.Queries[1].Args, oh.RecordKey("message.delete-bulk", "user-1", oh.RequestKey("r-1", "c-1", "m1", "m2", "m3"))) {
		t.Fatalf("one key; got %s", oh.Host.Queries[1].Args)
	}
}

func TestBulkDelete_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	other := digested(t)
	other.DeletedAt = "2026-10-21T12:00:00.000Z"
	script(oh.RecordedRow(t, other, true, 4, `{"result":{"server_seq":4}}`))

	out := oh.RunMain(t, main, bulk)

	// MUTATION: the digest not compared.
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "request_key_reused") {
		t.Fatalf("refused; got %s", out)
	}
	wroteNothing(t)
}

func TestBulkDelete_aRecordThatCouldNotBeReadIsRetryableAndWritesNothing(t *testing.T) {
	script(``)

	out := oh.RunMain(t, main, bulk)

	// MUTATION: a failed read taken for "not made".
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("refused retryably; got %s", out)
	}
	wroteNothing(t)
}

func TestBulkDelete_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	deletes()
	oh.Host.TxResults = nil

	out := oh.RunMain(t, main, bulk)

	if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("a failed commit is retried; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing announced; got %v", oh.Host.Publishes)
	}
}

func TestBulkDelete_anyoneButAnAdminDeletesOnlyTheirOwn(t *testing.T) {
	deletes()
	oh.Host.QueryResults[2] = `[]` // not an admin

	oh.RunMain(t, main, bulk)

	// MUTATION: the sender filter ignored for a member — a member deletes
	// anyone's messages.
	if got := oh.Host.TxOps[0]; !strings.Contains(got, `"c-1","[\"m1\",\"m2\",\"m3\"]",0,"user-1"`) {
		t.Fatalf("a member's read is limited to their own messages; got %s", got)
	}
}

func TestBulkDelete_noEligibleMessageIsNotFound(t *testing.T) {
	script(oh.NoRecord, `{"results":[{"rows":[]},{"rows":[]}]}`)

	out := oh.RunMain(t, main, bulk)

	if !strings.Contains(out, `"NOT_FOUND"`) || !strings.Contains(out, `"retryable":false`) {
		t.Fatalf("refused; got %s", out)
	}
	wroteNothing(t)
}

func TestBulkDelete_aFailedEligibilityOrGoneReadIsRetried(t *testing.T) {
	for _, reads := range []string{
		`{"results":[{"rows":[],"error":"boom"},{"rows":[]}]}`,
		`{"results":[{"rows":[{"message_id":"m1"}]},{"rows":[],"error":"boom"}]}`,
	} {
		script(oh.NoRecord, reads, entitled)

		out := oh.RunMain(t, main, bulk)

		// MUTATION: a failed read taken for "none" — refused NOT_FOUND for
		// good, or answered with nothing gone and the client restores
		// messages deleted for everybody.
		if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
			t.Fatalf("refused retryably; got %s", out)
		}
		wroteNothing(t)
	}
}

func TestBulkDelete_aFailedReadOfWhoIsToldWritesNothing(t *testing.T) {
	script(oh.NoRecord, eligible, `{"error":"boom"}`)

	out := oh.RunMain(t, main, bulk)

	// MUTATION: the read's failure ignored — deleted, and members never told.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("refused retryably; got %s", out)
	}
	wroteNothing(t)
}
