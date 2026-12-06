//go:build !wasip1

// message-request.accept runs once, however often the outbox sends it: one commit holds the accept, the member
// in every room, its event, the copies it owes and its record; it applies only
// to the caller's own pending invitation; a request found recorded is
// answered as it was.
//
// RULE FOR THIS FILE: every assertion traces to that contract. What the SQL
// does is executed in tests/specs/message-request-accept-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const acceptGroup = `{"conversation_id":"g1","user_id":"user-2","nonce":"n-1","accepted_at":"2026-10-06T10:00:00.000Z"}`

const finished = `[{"user_id":"user-2","is_active":1}]`

// The gates' one batch: the caller's row, the conversation's creator.
func gateReads(caller map[string]interface{}) string {
	return oh.BatchOf([]map[string]interface{}{caller}, creator)
}

// creator: who made the conversation; their tier (no NFT, no subscription —
// FREE) is the group's member cap.
var creator = []map[string]interface{}{{"created_by": "user-1"}}

// noTier is ResolveTier's two reads finding nothing: FREE.
var noTier = []string{`{"rows":[]}`, `{"rows":[]}`}

var invited = map[string]interface{}{"acceptance_status": "PENDING", "invited_by": "user-1"}

func script(body string, caller map[string]interface{}) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = append([]string{finished, oh.NoRecord}, noTier...)
	oh.Host.BatchResults = []string{gateReads(caller)}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestAccept_isOneCommitThatDoesNotGrowWithTheGroup(t *testing.T) {
	script(acceptGroup, invited)

	ack := answeredOnce(t, oh.RunMain(t, main, acceptGroup))

	// MUTATION: the rooms or the snapshot after the commit — a member in the
	// group and not its rooms, or without its settings, when a run stops.
	ops := oh.CommitWith(t, "SET acceptance_status = 'ACCEPTED'", "INSERT INTO commit_marks", "SELECT m.ref || ':' || ?",
		"INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	// MUTATION: a seq allocated and an event appended per member inside the
	// commit — a group of a few dozen breaks the 100-statement limit.
	allocs := 0
	for _, op := range ops {
		if strings.Contains(op.SQL, "UPDATE event_seq SET next_seq = next_seq + 1") {
			allocs++
		}
	}
	if allocs != 2 {
		t.Fatalf("one seq for the conversation, one statement for every marked room; got %d", allocs)
	}
	owed := oh.ArgsOf(ops, "INSERT INTO fanout_owed")
	for _, want := range []string{"message-request.accepted", "conversation.updated", "room.created"} {
		// MUTATION: each copy dropped in turn.
		if !strings.Contains(owed, want) {
			t.Fatalf("the accept owes %s; got %s", want, owed)
		}
	}
	key := oh.RecordKey("message-request.accept", "user-2", oh.RequestKey("g1", "mreq-accept", "user-2", "n-1"))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, key) {
		t.Fatalf("the record is the caller's own key for this accept, got %s", got)
	}
	// MUTATION: the conversation flipped ACTIVE where the guard refused.
	for _, f := range []string{"SET acceptance_status = 'ACCEPTED'", "SET status = 'ACTIVE'"} {
		if !strings.Contains(oh.SQLOf(ops, f), "applied = 1") {
			t.Fatalf("%s applies only where the guard held", f)
		}
	}
	oh.AssertRowSeqStamped(t, ops, "SET acceptance_status = 'ACCEPTED'", "conversation/g1")
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("answered at the seq its record holds, got %s", ack)
	}
	// MUTATION: the dead message_requests:accepted trigger kept — owed to a
	// topic nothing subscribes to.
	if strings.Contains(owed, "message_requests:accepted") {
		t.Fatalf("no trigger nobody reads; got %s", owed)
	}
	// MUTATION: the conversation's wake published directly after the commit —
	// lost on a failure there, never sent again by a retry or the sweep.
	if !oh.HomeWakeOwed(ops, "conversation/g1") {
		t.Fatalf("the commit owes the conversation its wake; got %v", ops)
	}
}

func TestAccept_theGuardIsTheCallersOwnPendingInvitation(t *testing.T) {
	script(acceptGroup, invited)

	oh.RunMain(t, main, acceptGroup)

	rec := oh.SQLOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log")
	// MUTATION: requested_by dropped from the guard — a join request whose row
	// changed since the gate's read is self-approved into the group.
	for _, want := range []string{"acceptance_status = 'PENDING'", "requested_by IS NULL", "left_at IS NULL"} {
		if !strings.Contains(rec, want) {
			t.Fatalf("the guard holds %q: %s", want, rec)
		}
	}
}

func TestAccept_aGuardRefusalIsAnsweredAndAnnouncesNothing(t *testing.T) {
	script(acceptGroup, invited)
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	ack := answeredOnce(t, oh.RunMain(t, main, acceptGroup))

	// MUTATION: the guard's miss answered done — the accept announced with no
	// row accepted (the old unchecked miss).
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "not_pending") || len(oh.Host.Publishes) != 0 {
		t.Fatalf("refused, nothing announced; got %s", ack)
	}
}

// The last free seat of a Free group is judged in the commit,
// refused by name. The commit's SQL is executed in
// tests/specs/message-request-accept-sql.test.ts. Old code: the guard held only
// the pending invitation, and an accept never counted the group's members.
func TestAccept_b4_theSeatsAreInTheGuard(t *testing.T) {
	script(acceptGroup, invited)

	oh.RunMain(t, main, acceptGroup)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	guard := oh.GuardOf(ops)
	// MUTATION: the seat term dropped — a Free group fills past its cap.
	if !strings.Contains(guard, "+ (1) <= ?") || !strings.Contains(record, "'"+oh.ReasonGroupFull+"'") {
		t.Fatalf("the guard holds the seat and names it: %s", record)
	}
	// MUTATION: the group's ceiling dropped — a paid group fills past 1024
	//or is refused under the plan's name.
	if strings.Count(guard, "+ (1) <= ?") != 2 || !strings.Contains(record, "'"+oh.ReasonGroupMaxMembers+"'") {
		t.Fatalf("the guard holds the group's ceiling and names it: %s", record)
	}
}

// A DM's request and accept are deposits, so nothing of a
// DM rides the accept — no block read, and every accept takes the group's join
// floor (the DM's floor of 0, went with the server's DMs).
func TestAccept_noDMRuleRidesTheAccept(t *testing.T) {
	script(acceptGroup, invited)

	oh.RunMain(t, main, acceptGroup)

	// MUTATION: the DM block read brought back.
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "user_blocks") {
			t.Fatalf("the accept reads a person's block: %s", tx)
		}
	}
	// MUTATION: the DM floor's CASE brought back.
	sql := oh.SQLOf(oh.CommitWith(t, "SET acceptance_status = 'ACCEPTED'"), "SET acceptance_status = 'ACCEPTED'")
	if !strings.Contains(sql, "join_seq = MAX(COALESCE(") || strings.Contains(sql, "CASE") {
		t.Fatalf("every accept takes the group's floor: %s", sql)
	}
}

func TestAccept_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	// No gate batch scripted: the row is ACCEPTED now, and a replay is answered
	// before the gate that would refuse it CONFLICT.
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, acceptGroup), true, 4, `{"result":{"server_seq":4}}`), oh.NothingOwed}

	ack := answeredOnce(t, oh.RunMain(t, main, acceptGroup))

	// MUTATION: BeginWrite's answer ignored, or below the gates.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was and writes nothing; got %s", ack)
	}
}

func TestAccept_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	other := decoded(t, acceptGroup)
	other.AcceptedAt = "2026-10-07T10:00:00.000Z"
	oh.Host.QueryResults = []string{finished, oh.RecordedRow(t, other, true, 4, `{"result":{"server_seq":4}}`)}

	ack := answeredOnce(t, oh.RunMain(t, main, acceptGroup))

	// MUTATION: the request handed to BeginWrite as less than it decoded (its
	// nonce): the conflict is the builder's (oramahost kills its own mutation);
	// the function's part is handing it the whole request — killed by the replay
	// test, whose recorded digest is the whole request's.
	if !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused; got %s", ack)
	}
}

func TestAccept_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{finished}

	ack := answeredOnce(t, oh.RunMain(t, main, acceptGroup))

	// MUTATION: BeginWrite's answer ignored (`if done` removed) — the write
	// runs on past a record it could not read.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("refused retryably, nothing written; got %s", ack)
	}
}

func TestAccept_theGatesStillRefuse(t *testing.T) {
	for name, c := range map[string]struct {
		caller []map[string]interface{}
		code   string
	}{
		"no row":       {[]map[string]interface{}{}, "NOT_FOUND"},
		"not pending":  {[]map[string]interface{}{{"acceptance_status": "ACCEPTED"}}, "CONFLICT"},
		"join request": {[]map[string]interface{}{{"acceptance_status": "PENDING", "requested_by": "user-2"}}, "AUTH_FORBIDDEN"},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-2"
		oh.Host.QueryResults = []string{finished, oh.NoRecord}
		oh.Host.BatchResults = []string{oh.BatchOf(c.caller, creator)}

		ack := answeredOnce(t, oh.RunMain(t, main, acceptGroup))

		// MUTATION: each gate removed in turn — the join request one is a
		// self-approval hole.
		if !strings.Contains(ack, c.code) || len(oh.WriteTxs(t)) != 0 {
			t.Fatalf("%s: refused %s, nothing written; got %s", name, c.code, ack)
		}
	}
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
