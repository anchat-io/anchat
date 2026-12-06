//go:build !wasip1

// reaction.remove runs once, however often the outbox sends it: the removal, its event, the message
// owner's feed copy and its record are one commit, and a request found
// recorded — right after auth, before the membership gate — is answered as it
// was.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const unreact = `{"reaction_id":"r-1","message_id":"m-1","conversation_id":"c-1","user_id":"user-1",` +
	`"emoji":"👍","nonce":"r-1","base_seq":7}`

const finished = `[{"user_id":"user-1","is_active":1}]`

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// script: the caller, its record read (not made), membership, the message and
// its sender; then the commit's answer.
func script(member, message, tx string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, member, message}
	if tx != "" {
		oh.Host.TxResults = []string{tx}
	}
}

func TestReactionRemove_theRemovalTheOwnersCopyAndTheRecordAreOneCommit(t *testing.T) {
	script(`[{"c":1}]`, `[{"sender_id":"user-2"}]`, oh.TxAuto)

	out := oh.RunMain(t, main, unreact)

	// MUTATION: the owner's copy or the record outside the removal's commit —
	// a failure in between loses the copy for good, or the retry removes a
	// reaction added since.
	ops := oh.CommitWith(t, "UPDATE message_reactions", "INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("reaction.remove", "user-1",
		oh.RequestKey("m-1", "user-1", "👍", "remove", "r-1"))) {
		t.Fatalf("the record is the caller's own key for this removal, got %s", got)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO fanout_owed"); !strings.Contains(got, "user/user-2/feed") {
		t.Fatalf("the message's owner is owed the copy, got %s", got)
	}
	// MUTATION: the removal narrowed to the emoji — a reaction changed since
	// on a device this one had heard of stays, against the user's "no
	// reaction here". (One changed on a device it had NOT heard of is the
	// guard's to refuse.)
	key := oh.RecordKey("reaction.remove", "user-1", oh.RequestKey("m-1", "user-1", "👍", "remove", "r-1"))
	if got := oh.ArgsOf(ops, "UPDATE message_reactions"); !strings.HasPrefix(got, "[[conversation/c-1 ") || !strings.HasSuffix(got, " m-1 user-1 "+key+"]]") {
		t.Fatalf("the removal takes the caller's reaction on the message whatever its emoji, got %s", got)
	}
	// MUTATION: the row deleted again — the snapshot then cannot tell a device
	// that missed this event that the reaction is gone. What it
	// leaves is executed in tests/specs/reaction-remove-sql.test.ts.
	if sql := oh.SQLOf(ops, "UPDATE message_reactions"); !strings.Contains(sql, "SET removed = 1, emoji = '', server_seq = "+oh.SeqRefSQL()) {
		t.Fatalf("the removal keeps the row, removed, at the commit's seq: %s", sql)
	}
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"server_seq":9`) {
		t.Fatalf("the removal is answered at its recorded seq, got %s", out)
	}
	if !oh.HomeWakeOwed(ops, "conversation/c-1") {
		t.Fatalf("the commit owes the conversation its wake; ops were %v", ops)
	}
	// Judged like an add, on the same value, and recorded as
	// its last decision.
	// MUTATION: the removal left unjudged, or recording nothing.
	if bad := oh.DecidedBy(ops, "user-1", "conversation/c-1", "reaction", "m-1", []string{"user-1"}, 7); bad != "" {
		t.Fatal(bad)
	}
}

func TestReactionRemove_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	script(`[{"c":1}]`, `[{"sender_id":"user-2"}]`, oh.TxAuto)

	out := oh.RunMain(t, main, strings.Replace(unreact, `,"base_seq":7`, "", 1))

	if !strings.Contains(out, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a removal without base_seq is refused and writes nothing, got %s", out)
	}
}

func TestReactionRemove_aRemovalOnOnesOwnMessageOwesNoCopy(t *testing.T) {
	script(`[{"c":1}]`, `[{"sender_id":"user-1"}]`, oh.TxAuto)

	oh.RunMain(t, main, unreact)

	// MUTATION: the owner taken whoever they are — one's own feed is told of
	// one's own removal twice.
	ops := oh.CommitWith(t, "UPDATE message_reactions")
	for _, op := range ops {
		// The conversation's own wake is no copy (oh.HomeWakeOwed).
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && !strings.Contains(op.SQL, "SELECT ?, ?, ?, 'wake'") {
			t.Fatalf("a removal on one's own message owes no copy; got %s %v", op.SQL, op.Args)
		}
	}
	if !oh.HomeWakeOwed(ops, "conversation/c-1") {
		t.Fatalf("the conversation is still owed its wake; ops were %v", ops)
	}
}

func TestReactionRemove_aRequestMadeAlreadyIsAnsweredAsItWasFromACallerWhoLeft(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, unreact), true, 6, `{"result":{"server_seq":6}}`), oh.NothingOwed, `[]`}

	out := oh.RunMain(t, main, unreact)

	// MUTATION: the record read removed, or after the membership gate.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"server_seq":6`) || strings.Count(out, `"ok":`) != 1 {
		t.Fatalf("a replay is answered once, as it was; got %s", out)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestReactionRemove_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	other := decoded(t, unreact)
	other.ConversationID = "c-2"
	oh.Host.QueryResults = []string{finished, oh.RecordedRow(t, other, true, 6, `{"result":{"server_seq":6}}`)}

	out := oh.RunMain(t, main, unreact)

	// MUTATION: the digest not compared.
	if !strings.Contains(out, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("another request under a recorded key is refused, got %s", out)
	}
}

func TestReactionRemove_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished} // the record read fails

	out := oh.RunMain(t, main, unreact)

	// MUTATION: a failed read taken for "not made".
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, nothing written; got %s", out)
	}
}

func TestReactionRemove_gatesStillRefuse(t *testing.T) {
	for _, c := range []struct{ name, member, message, body, want string }{
		// MUTATION: the membership gate removed.
		{"not a participant", `[]`, `[{"sender_id":"user-2"}]`, unreact, `"AUTH_FORBIDDEN"`},
		// MUTATION: the message gate removed — removals injected on a
		// conversation the message is not in.
		{"message elsewhere", `[{"c":1}]`, `[]`, unreact, `"VALIDATION_FAILED"`},
		{"message unreadable", `[{"c":1}]`, ``, unreact, `"STORAGE_ERROR"`},
		// MUTATION: the nonce check removed — every removal of an emoji shares
		// one record, and re-adding then removing it again no-ops.
		{"no nonce", `[{"c":1}]`, `[{"sender_id":"user-2"}]`, strings.Replace(unreact, `,"nonce":"r-1"`, "", 1), "request_key_required"},
	} {
		script(c.member, c.message, oh.TxAuto)
		if out := oh.RunMain(t, main, c.body); !strings.Contains(out, c.want) || oh.Wrote() {
			t.Fatalf("%s: want %s and nothing written, got %s", c.name, c.want, out)
		}
	}
}
