//go:build !wasip1

// message.pin runs once, however often the outbox sends it: the pin, its event, the push it owes and its
// record are one commit, and only for a message not pinned yet; a request
// found recorded — right after auth, before the admin gate and the message
// lookup — is answered as it was. The guard's SQL is executed in
// tests/specs/message-pin-sql.test.ts.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const pin = `{"pin_id":"pin-1","conversation_id":"c-1","message_id":"m-1","pinned_by":"user-1",` +
	`"pinned_at":"2026-10-23T10:00:00.000Z","base_seq":7}`

const finished = `[{"user_id":"user-1","is_active":1}]`

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// script: the caller, its record read (not made), the conversation, the
// caller's standing in it, the message; then the commit's answer.
func script(conv, standing, message, tx string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, conv, standing, message}
	if tx != "" {
		oh.Host.TxResults = []string{tx}
	}
}

const group = `[{"conversation_type":"GROUP"}]`
const admin = `[{"role":"ADMIN"}]`
const stands = `[{"c":1}]`

func TestPin_isOneCommitThatOwesItsPush(t *testing.T) {
	script(group, admin, stands, oh.TxAuto)

	out := oh.RunMain(t, main, pin)

	// MUTATION: the record or the push outside the pin's commit — a retry pins
	// and pushes again, or a failure in between loses the push.
	ops := oh.CommitWith(t, "INSERT INTO message_pins", "INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("message.pin", "user-1", "pin-1")) {
		t.Fatalf("the record must be the caller's own key for this pin, got %s", got)
	}
	owed := oh.ArgsOf(ops, "INSERT INTO fanout_owed")
	for _, want := range []string{"messages:new", " publish message.new ", `"message_id":"pin-1:pin"`, `"kind":"message_pinned"`,
		`"deep_link_message_id":"m-1"`} {
		if !strings.Contains(owed, want) {
			t.Fatalf("the push carries %s; owed %s", want, owed)
		}
	}
	if got := oh.ArgsOf(ops, "UPDATE event_seq"); strings.Contains(got, "messages:new") {
		t.Fatalf("the push trigger takes no seq of its own, got %s", got)
	}
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"server_seq":9`) || !strings.Contains(out, `"pin_id":"pin-1"`) {
		t.Fatalf("the pin is answered with its commit's seq; got %s", out)
	}
	// MUTATION: the conversation's wake published directly after the commit —
	// lost on a failure there, never sent again by a retry or the sweep.
	if !oh.HomeWakeOwed(ops, "conversation/c-1") {
		t.Fatalf("the commit owes the conversation its wake; got %v", ops)
	}
}

// A message is pinned once: the old ON CONFLICT DO NOTHING was unchecked, and
// announced and pushed a pin that never landed.
func TestPin_pinsOnlyAMessageNotPinnedYet(t *testing.T) {
	script(group, admin, stands, oh.TxAuto)

	oh.RunMain(t, main, pin)

	ops := oh.CommitWith(t, "INSERT INTO message_pins")
	// MUTATION: the guard dropped, the insert not held back by it, or the
	// insert given its ON CONFLICT DO NOTHING back.
	if rec := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(rec, "NOT EXISTS (SELECT 1 FROM message_pins") {
		t.Fatalf("the pin's guard is a message not pinned yet, got %s", rec)
	}
	if sql := oh.SQLOf(ops, "INSERT INTO message_pins"); !strings.Contains(sql, "applied = 1") || strings.Contains(sql, "ON CONFLICT") {
		t.Fatalf("the pin is a plain insert waiting on its guard, got %s", sql)
	}
	// And only from a decider that knew the last pin or unpin
	// of the message, recorded as that decision.
	// MUTATION: the decision guard dropped, or its base not the request's.
	if bad := oh.DecidedBy(ops, "user-1", "conversation/c-1", "message-pin", "m-1", nil, 7); bad != "" {
		t.Fatal(bad)
	}
}

func TestPin_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	script(group, admin, stands, oh.TxAuto)

	out := oh.RunMain(t, main, strings.Replace(pin, `,"base_seq":7`, "", 1))

	// MUTATION: an absent base_seq taken as 0.
	if !strings.Contains(out, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a pin without base_seq is refused and writes nothing, got %s", out)
	}
}

func TestPin_aMessagePinnedAlreadyIsDoneWithNoSeqAndPushesNothing(t *testing.T) {
	script(group, admin, stands, oh.TxAutoRefused)

	out := oh.RunMain(t, main, pin)

	// MUTATION: the refusal a CONFLICT — the outbox row of a pin made on
	// another device is left FAILED.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"already_pinned":true`) || strings.Contains(out, "server_seq") {
		t.Fatalf("a message pinned already is pinned as asked, with no seq; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced or pushed; publishes were %v", oh.Host.Publishes)
	}
}

func TestPin_aRequestMadeAlreadyIsAnsweredAsItWasFromACallerNoLongerAdmin(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, pin), true, 6, `{"result":{"pin_id":"pin-1","server_seq":6}}`), oh.NothingOwed,
		group, `[]`}

	out := oh.RunMain(t, main, pin)

	// MUTATION: the record read removed, or after the admin gate.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"server_seq":6`) || strings.Count(out, `"ok":`) != 1 {
		t.Fatalf("a replay is answered once, as it was; got %s", out)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and pushes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestPin_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	other := decoded(t, pin)
	other.MessageID = "m-2"
	oh.Host.QueryResults = []string{finished, oh.RecordedRow(t, other, true, 6, `{"result":{"pin_id":"pin-1","server_seq":6}}`)}

	out := oh.RunMain(t, main, pin)

	// MUTATION: the digest not compared — a pin of m-1 under the id of a pin
	// of m-2 is answered as made.
	if !strings.Contains(out, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("another request under a recorded key is refused, got %s", out)
	}
}

func TestPin_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished} // the record read fails

	out := oh.RunMain(t, main, pin)

	// MUTATION: a failed read taken for "not made" — the pin is pushed again.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, nothing written; got %s", out)
	}
}

func TestPin_aFailedCommitIsRetryableAndPushesNothing(t *testing.T) {
	script(group, admin, stands, "")

	out := oh.RunMain(t, main, pin)

	if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit is refused retryably and pushes nothing, got %s", out)
	}
}

func TestPin_gatesStillRefuse(t *testing.T) {
	for _, c := range []struct{ name, conv, standing, message, want string }{
		// MUTATION: the admin gate removed, or a participant gate brought back for
		// some type of conversation (the DM branch, gone) — any member
		// pins for everyone.
		{"a group member", group, `[]`, stands, `"AUTH_FORBIDDEN"`},
		{"no conversation", `[]`, admin, stands, `"NOT_FOUND"`},
		// MUTATION: the message gate removed — a pin of a deleted message, or
		// of one in another conversation.
		{"no message", group, admin, `[]`, `"NOT_FOUND"`},
	} {
		script(c.conv, c.standing, c.message, oh.TxAuto)
		if out := oh.RunMain(t, main, pin); !strings.Contains(out, c.want) || oh.Wrote() {
			t.Fatalf("%s: want %s and nothing written, got %s", c.name, c.want, out)
		}
	}
}

// Pinning in a room is the member's right in the GROUP — IsAdmin's one
// statement (executed on real rows in tests/specs/is-admin-sql.test.ts, where a
// member demoted in the group is no admin of its rooms whatever an old room row
// says), asked of the room's conversation. A read answering no row refuses the
// pin and writes nothing.
func TestPin_aMemberDemotedInTheGroupCannotPinInItsRoom(t *testing.T) {
	script(`[{"conversation_type":"CHANNEL"}]`, `[]`, stands, oh.TxAuto)

	out := oh.RunMain(t, main, pin)

	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || oh.Wrote() {
		t.Fatalf("a demoted admin pins nothing; got %s", out)
	}
	oh.HeldIsAdminRead(t, "user-1", "c-1")
}
