//go:build !wasip1

// reaction.add runs once, however often the outbox sends it: the reaction, its event, the message owner's feed
// copy and its record are one commit, and a request found recorded — right
// after auth, before the membership gate — is answered as it was. Its SQL is
// executed in tests/specs/reaction-add-sql.test.ts.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const react = `{"reaction_id":"00000000-0000-4000-8000-000000000001","message_id":"m-1","conversation_id":"c-1","user_id":"user-1",` +
	`"emoji":"👍","created_at":"2026-10-23T10:00:00.000Z","base_seq":7}`

const finished = `[{"user_id":"user-1","is_active":1}]`

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// script: the caller, its record read (not made), membership, the message;
// then the commit's answer.
func script(member, message, tx string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, member, message}
	if tx != "" {
		oh.Host.TxResults = []string{tx}
	}
}

func failedAt(i int) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "constraint failed", "code": "CONSTRAINT_VIOLATION"}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}

func TestReactionAdd_theReactionTheOwnersCopyAndTheRecordAreOneCommit(t *testing.T) {
	script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto)

	out := oh.RunMain(t, main, react)

	// MUTATION: the owner's copy or the record outside the reaction's commit —
	// a failure in between loses the copy for good.
	ops := oh.CommitWith(t, "INSERT INTO message_reactions", "INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("reaction.add", "user-1", "00000000-0000-4000-8000-000000000001")) {
		t.Fatalf("the record is the caller's own key for this reaction, got %s", got)
	}
	// The owner is the message's sender, selected in the commit, and never
	// the reactor themselves.
	if owed := oh.SQLOf(ops, "INSERT INTO fanout_owed"); !strings.Contains(owed, "'user/' || m.sender_id || '/feed'") ||
		!strings.Contains(owed, "m.sender_id != r.user_id") {
		t.Fatalf("the owner's feed, never one's own, is owed the copy; got %s", owed)
	}
	if ev := oh.SQLOf(ops, "INSERT INTO events"); !strings.Contains(ev, "FROM message_reactions r") {
		t.Fatalf("the event is the row as the commit leaves it, got %s", ev)
	}
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"server_seq":9`) || !strings.Contains(out, `"reaction_id":"00000000-0000-4000-8000-000000000001"`) {
		t.Fatalf("the reaction is answered at its recorded seq, got %s", out)
	}
	if !oh.HomeWakeOwed(ops, "conversation/c-1") {
		t.Fatalf("the commit owes the conversation its wake; ops were %v", ops)
	}
}

// One reaction per user per message, so an add overwrites —
// taken only from a device that knew the last add or remove of this user's
// reaction here, and recorded as that decision.
func TestReactionAdd_isJudgedByWhatItsDeviceKnewAndRecordsItself(t *testing.T) {
	script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto)

	oh.RunMain(t, main, react)

	ops := oh.CommitWith(t, "INSERT INTO message_reactions", "INSERT INTO state_decisions")
	// MUTATION: the decision guard dropped, its field not the reacting user, or
	// its base not the request's.
	if bad := oh.DecidedBy(ops, "user-1", "conversation/c-1", "reaction", "m-1", []string{"user-1"}, 7); bad != "" {
		t.Fatal(bad)
	}
	// MUTATION: the reaction written whatever the guard said.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO message_reactions"), "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatal("the reaction is written only where its guard held")
	}
}

func TestReactionAdd_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto)

	out := oh.RunMain(t, main, strings.Replace(react, `,"base_seq":7`, "", 1))

	// MUTATION: an absent base_seq taken as 0.
	if !strings.Contains(out, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a reaction without base_seq is refused and writes nothing, got %s", out)
	}
}

// One reaction per (message, user) is the row's identity by design; the id is
// the client's, and an id another reaction holds is refused, never announced.
func TestReactionAdd_aReactionIDAnotherReactionHoldsIsTaken(t *testing.T) {
	script(`[{"c":1}]`, `[{"c":1}]`, failedAt(3))

	out := oh.RunMain(t, main, react)

	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, `"reason":"taken"`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("an id another reaction holds is refused, nobody told; got %s", out)
	}
}

func TestReactionAdd_aRequestMadeAlreadyIsAnsweredAsItWasFromACallerWhoLeft(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, react), true, 6, `{"result":{"reaction_id":"00000000-0000-4000-8000-000000000001","server_seq":6}}`),
		oh.NothingOwed, `[]`} // no longer a participant

	out := oh.RunMain(t, main, react)

	// MUTATION: the record read removed, or put after the membership gate —
	// the retry of a reaction that landed is refused AUTH_FORBIDDEN.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"server_seq":6`) || strings.Count(out, `"ok":`) != 1 {
		t.Fatalf("a replay is answered once, as it was; got %s", out)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestReactionAdd_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	other := decoded(t, react)
	other.Emoji = "❤️"
	oh.Host.QueryResults = []string{finished, oh.RecordedRow(t, other, true, 6, `{"result":{"reaction_id":"00000000-0000-4000-8000-000000000001","server_seq":6}}`)}

	out := oh.RunMain(t, main, react)

	// MUTATION: the digest not compared.
	if !strings.Contains(out, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("another request under a recorded key is refused, got %s", out)
	}
}

func TestReactionAdd_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished} // the record read fails

	out := oh.RunMain(t, main, react)

	// MUTATION: a failed read taken for "not made" — the reaction runs again.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, nothing written; got %s", out)
	}
}

func TestReactionAdd_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	script(`[{"c":1}]`, `[{"c":1}]`, "")

	out := oh.RunMain(t, main, react)

	if !strings.Contains(out, `"ok":false`) || !strings.Contains(out, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit is refused retryably and wakes nobody, got %s", out)
	}
}

func TestReactionAdd_gatesStillRefuse(t *testing.T) {
	for _, c := range []struct{ name, member, message, want string }{
		// MUTATION: the membership gate removed — a stranger reacts in a
		// conversation they are not in.
		{"not a participant", `[]`, `[{"c":1}]`, `"AUTH_FORBIDDEN"`},
		// MUTATION: the message gate removed — a reaction on another
		// conversation's message (cross-conversation IDOR).
		{"message elsewhere", `[{"c":1}]`, `[]`, `"VALIDATION_FAILED"`},
		{"message unreadable", `[{"c":1}]`, ``, `"STORAGE_ERROR"`},
	} {
		script(c.member, c.message, oh.TxAuto)
		if out := oh.RunMain(t, main, react); !strings.Contains(out, c.want) || oh.Wrote() {
			t.Fatalf("%s: want %s and nothing written, got %s", c.name, c.want, out)
		}
	}
}

// A reaction's id is a UUID: a device names a removal it
// learned of without the row by a derived id of another form, and an add that
// took that name failed on every such device and stopped the conversation's
// sync there.
func TestReactionAdd_anIDThatIsNotAUUIDIsRefused(t *testing.T) {
	for _, id := range []string{"removed:m-1:user-2", "r-1", "00000000-0000-4000-8000-00000000000"} {
		script(`[{"c":1}]`, `[{"c":1}]`, oh.TxAuto)
		body := strings.Replace(react, "00000000-0000-4000-8000-000000000001", id, 1)
		// MUTATION: the UUID check removed — the derived id of a removal is
		// accepted as a reaction's.
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
			t.Fatalf("%q: refused and nothing written, got %s", id, out)
		}
	}
}
