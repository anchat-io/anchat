//go:build !wasip1

// join-request.reject runs once, however often the outbox sends it: one commit holds the decline, its copies
// (the requester's inbox, the group's admins' topic) and its record;
// it applies only while the request is still pending; a request found recorded
// is answered as it was.
//
// RULE FOR THIS FILE: every assertion traces to that contract. What the SQL
// does is executed in tests/specs/join-request-reject-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const reject = `{"conversation_id":"g1","participant_id":"p-2","requester_user_id":"user-2",` +
	`"nonce":"n-1","rejected_at":"2026-10-23T10:00:00.000Z"}`

const finished = `[{"user_id":"admin-1","is_active":1}]`

const isAdmin = `[{"role":"ADMIN"}]`

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestReject_isOneCommitAnsweredAtItsRecordedSeq(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isAdmin}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := answeredOnce(t, oh.RunMain(t, main, reject))

	// MUTATION: a copy appended after the commit — lost on a failure there, and
	// sent again by a retry that runs the reject again.
	ops := oh.CommitWith(t, "SET acceptance_status = 'DECLINED'", "INSERT INTO events",
		"INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	if n := strings.Count(fmtOps(ops), "INSERT INTO fanout_owed"); n != 2 {
		t.Fatalf("one owed insert for the requester's inbox, one for the group's admins' topic; got %d", n)
	}
	// MUTATION: the key without the group or the requester — a nonce sent
	// again naming another group is answered as this reject.
	key := oh.RecordKey("join-request.reject", "admin-1",
		oh.RequestKey("p-2", "reject", "n-1", "g1", "user-2"))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, key) {
		t.Fatalf("the record is keyed on every field a retry acts on, got %s", got)
	}
	// MUTATION: the decline not held back by the guard — a reject landing after
	// an approval declines a member.
	if sql := oh.SQLOf(ops, "SET acceptance_status = 'DECLINED'"); !strings.Contains(sql, "applied = 1") {
		t.Fatalf("the decline applies only where the guard held: %s", sql)
	}
	// MUTATION: the guard without left_at — a withdrawn request is declined
	// and announced.
	if rec := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(rec, "acceptance_status = 'PENDING'") ||
		!strings.Contains(rec, "left_at IS NULL") {
		t.Fatalf("the guard is a current pending request: %s", rec)
	}
	oh.AssertRowSeqStamped(t, ops, "SET acceptance_status = 'DECLINED'", "conversation/g1")
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("the reject is answered at the seq its record holds, got %s", ack)
	}
	// A request is admins-only data. MUTATION: the decline back on the
	// conversation's topic — every member's device stores it.
	if bad := oh.EventOnConversation(ops, "join-request.rejected"); bad != "" {
		t.Fatalf("the decline never rides the conversation's topic: %s", bad)
	}
	// MUTATION: the admins' topic copy dropped (or sent to the admins of this
	// moment's inboxes) — an admin promoted later replays a request still open.
	if sql := oh.JoinRequestEventOnAdminsTopic(ops, "join-request.rejected"); sql == "" ||
		!strings.Contains(sql, "applied = 1") {
		t.Fatalf("the decline is owed to the group's admins' topic where the reject applied; got %v", ops)
	}
	if oh.SQLOf(ops, "a.role IN ('OWNER', 'ADMIN')") != "" {
		t.Fatal("no copy goes to the admins of this moment's own inboxes")
	}
	// The requester's own inbox keeps its copy.
	if !strings.Contains(oh.ArgsOf(ops, "'user/' || p.user_id || '/requests'"), "join-request.rejected-self") {
		t.Fatal("the requester's inbox is told its request was declined")
	}
}

func TestReject_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, reject), true, 4, `{"result":{"server_seq":4}}`),
		oh.NothingOwed,
	}

	ack := answeredOnce(t, oh.RunMain(t, main, reject))

	// MUTATION: BeginWrite's answer ignored — the retry declines a NEW request the
	// same person made since.
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was, got %s", ack)
	}
}

func TestReject_aReplayIsAnsweredEvenByAnAdminNoMore(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	// No admin read scripted: a replay is answered before the gate.
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, reject), true, 4, `{"result":{"server_seq":4}}`),
		oh.NothingOwed,
	}

	ack := answeredOnce(t, oh.RunMain(t, main, reject))

	// MUTATION: BeginWrite after the admin gate — a reject that landed is
	// refused AUTH_FORBIDDEN once its admin is demoted.
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a reject that landed is answered as done, got %s", ack)
	}
}

func TestReject_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	other := decoded(t, reject)
	other.RejectedAt = "2026-10-23T11:00:00.000Z"
	oh.Host.QueryResults = []string{finished, oh.RecordedRow(t, other, true, 4, `{"result":{"server_seq":4}}`)}

	ack := answeredOnce(t, oh.RunMain(t, main, reject))

	// MUTATION: the request handed to BeginWrite as less than it decoded (its
	// nonce): the conflict is the builder's (oramahost kills its own mutation);
	// the function's part is handing it the whole request — killed by the replay
	// test, whose recorded digest is the whole request's.
	if !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing, got %s", ack)
	}
}

func TestReject_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished} // the record read fails

	ack := answeredOnce(t, oh.RunMain(t, main, reject))

	// MUTATION: BeginWrite's answer ignored (`if done` removed) — the reject
	// runs on past a record it could not read.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("a reject whose record could not be read is refused retryably and not written; got %s", ack)
	}
}

func TestReject_nothingPendingIsRefusedAndAnnouncesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isAdmin}
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	ack := answeredOnce(t, oh.RunMain(t, main, reject))

	// MUTATION: the refusal answered as done — the admin's device keeps a
	// decline the server never made.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "not_pending") {
		t.Fatalf("a request no longer pending is refused, got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("a refused reject wakes nobody; got %v", oh.Host.Publishes)
	}
}

func TestReject_onlyAnAdminRejects(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `[]`}

	ack := answeredOnce(t, oh.RunMain(t, main, reject))

	// MUTATION: the admin gate removed — any member declines anyone's request.
	if !strings.Contains(ack, "AUTH_FORBIDDEN") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a non-admin is refused and writes nothing, got %s", ack)
	}
}

func fmtOps(ops []oh.TxOp) string {
	var b strings.Builder
	for _, op := range ops {
		b.WriteString(op.SQL)
		b.WriteString("\n")
	}
	return b.String()
}

// answeredOnce: a run gives one answer. A function that went on after
// BeginWrite answered — its `done` ignored — answers twice.
func answeredOnce(t *testing.T, ack string) string {
	t.Helper()
	if n := strings.Count(ack, `{"ok":`); n != 1 {
		t.Fatalf("one answer per run; got %d: %s", n, ack)
	}
	return ack
}

// The caller is still an owner or admin as the commit starts —
// a demotion landing after the read declines nobody — and the miss is refused
// by name (executed in tests/specs/join-request-reject-sql.test.ts).
func TestReject_b6_theCallersRoleIsInTheCommitsGuard(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isAdmin}
	oh.Host.TxResults = []string{oh.TxAuto}

	oh.RunMain(t, main, reject)

	ops := oh.CommitWith(t, "SET acceptance_status = 'DECLINED'")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the role left out of the guard — the read is the only gate.
	if !strings.Contains(oh.GuardOf(ops), "gr.role IN ('OWNER', 'ADMIN')") || !strings.Contains(record, oh.ReasonNotAnAdmin) {
		t.Fatalf("the guard asks the caller's role and names its miss: %s", record)
	}
	if args := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(args, " admin-1 g1 g1 ") {
		t.Fatalf("the role asked is the caller's; got %s", args)
	}
}
