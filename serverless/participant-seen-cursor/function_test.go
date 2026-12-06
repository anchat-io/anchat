//go:build !wasip1

// participant.seen-cursor runs once, however often the outbox sends it: one commit holds the advance, its event
// and its record; a request found recorded — right after auth, before the
// membership gate — is answered as it was without writing again; an advance
// that moves neither watermark is its guard refusing, answered done with no
// event. The guard and the advance are executed in
// tests/specs/participant-seen-cursor-sql.test.ts.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const seen = `{"conversation_id":"c-1","last_seen_reaction_at":"2026-10-23T10:00:00.000Z"}`

const finished = `[{"user_id":"user-1","is_active":1}]`

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func script(record string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, record, `[{"c":1}]`}
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestSeen_isOneCommitAnsweredAtItsRecordedSeq(t *testing.T) {
	script(oh.NoRecord)

	ack := oh.RunMain(t, main, seen)

	// MUTATION: the watermark written apart, before the commit — a failure in
	// between leaves it without its record (the testnet "burned key" shape,
	// reversed: a write with no record announces nothing).
	ops := oh.CommitWith(t, "UPDATE conversation_participants", "INSERT INTO events", "INSERT INTO idempotency_log")
	key := oh.RecordKey("participant.seen-cursor", "user-1",
		oh.RequestKey("c-1", "seen", "2026-10-23T10:00:00.000Z", ""))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, key) {
		t.Fatalf("the record is the caller's own key for these cursor values, got %s", got)
	}
	if len(oh.Host.Executes) != 0 {
		t.Fatalf("nothing is written outside the commit; executes %v", oh.Host.Executes)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) || !strings.Contains(ack, `"advanced":true`) {
		t.Fatalf("the advance is answered with the seq its record holds, got %s", ack)
	}
	if !oh.HomeWakeOwed(ops, "user/user-1/feed") {
		t.Fatalf("the commit owes the caller's own feed its wake; ops were %v", ops)
	}
}

func TestSeen_theAdvanceIsGuardedAndOnlyTheNamedColumnMoves(t *testing.T) {
	script(oh.NoRecord)

	oh.RunMain(t, main, seen)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the guard dropped — an advance that moves nothing (another
	// device got further first) allocates a seq and wakes every device.
	if !strings.Contains(record, "last_seen_reaction_at < ?") || !strings.Contains(record, "last_seen_mention_at < ?") {
		t.Fatalf("the record holds whether the advance moves a watermark; got %s", record)
	}
	// MUTATION: the update without w.Applied() — a refused advance still
	// writes.
	if upd := oh.SQLOf(ops, "UPDATE conversation_participants"); !strings.Contains(upd, "FROM idempotency_log WHERE key = ? AND applied = 1") ||
		!strings.Contains(upd, "SET last_seen_reaction_at = ?") {
		t.Fatalf("the reaction watermark advances only where the guard held; got %s", upd)
	}
	// MUTATION: both watermark updates sent whatever the request names — a
	// mention cursor set to "" by a reaction-only advance.
	if oh.SQLOf(ops, "SET last_seen_mention_at") != "" {
		t.Fatal("a reaction-only advance never touches the mention watermark")
	}
}

func TestSeen_anAdvanceThatMovesNothingIsDoneAndWakesNobody(t *testing.T) {
	script(oh.NoRecord)
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	ack := oh.RunMain(t, main, seen)

	// MUTATION: the refusal answered as an error — the outbox retries a stale
	// advance eight times, or marks a harmless no-op failed.
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"advanced":false`) || strings.Contains(ack, "server_seq") {
		t.Fatalf("an advance that moved nothing is answered done, with no seq, got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("it wakes nobody — the device that moved the cursor did; publishes %v", oh.Host.Publishes)
	}
}

func TestSeen_aRequestMadeAlreadyIsAnsweredAsItWasFromACallerWhoLeft(t *testing.T) {
	// The advance landed and its ack was lost; the caller left since. Nothing
	// past the record read is scripted: the membership read would fail
	// (AUTH_FORBIDDEN) if it ran.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, seen), true, 4, `{"result":{"advanced":true,"server_seq":4}}`), oh.NothingOwed}

	ack := oh.RunMain(t, main, seen)

	// MUTATION: BeginWrite moved after the membership gate — the replay of an
	// advance that was made is refused AUTH_FORBIDDEN.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestSeen_aRefusedRequestIsAnsweredItsRefusalAgain(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, seen), false, 0, `{"result":{"advanced":false}}`)}

	ack := oh.RunMain(t, main, seen)

	if !strings.Contains(ack, `"advanced":false`) || len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a refused advance sent again is answered its refusal and writes nothing; got %s", ack)
	}
}

func TestSeen_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	other := decoded(t, seen)
	other.ConversationID = "c-2"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, other, true, 4, `{"result":{"advanced":true,"server_seq":4}}`)}

	ack := oh.RunMain(t, main, seen)

	// MUTATION: the record's digest not compared with this request's (the
	// builder's answerRecorded).
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing, got %s", ack)
	}
}

func TestSeen_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished} // the record read fails

	ack := oh.RunMain(t, main, seen)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, nothing written; got %s tx=%v", ack, oh.Host.TxOps)
	}
}

func TestSeen_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	script(oh.NoRecord)
	oh.Host.TxResults = nil

	ack := oh.RunMain(t, main, seen)

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit is refused retryably and wakes nobody; got %s publishes=%v", ack, oh.Host.Publishes)
	}
}

// Every gate the advance had still refuses, and writes nothing.
func TestSeen_gatesStillRefuse(t *testing.T) {
	cases := []struct {
		name, body, code string
		queries          []string
	}{
		// MUTATION: the conversation check removed.
		{"no conversation", `{"last_seen_reaction_at":"2026-10-23T10:00:00.000Z"}`, "VALIDATION_FAILED", []string{finished}},
		// MUTATION: the no-cursor check removed — a request naming no
		// watermark keys on the conversation alone.
		{"no cursor", `{"conversation_id":"c-1"}`, "VALIDATION_FAILED", []string{finished}},
		// MUTATION: the participant gate removed — a stranger writes a
		// watermark on someone else's row set.
		{"not a participant", seen, "AUTH_FORBIDDEN", []string{finished, oh.NoRecord, `[]`}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			oh.ResetHost()
			oh.Host.CallerJWT = "wallet-1"
			oh.Host.QueryResults = c.queries
			oh.Host.TxResults = []string{oh.TxAuto}

			ack := oh.RunMain(t, main, c.body)

			if !strings.Contains(ack, `"`+c.code+`"`) || len(oh.Host.TxOps) != 0 {
				t.Fatalf("refused %s and nothing written; got %s tx=%v", c.code, ack, oh.Host.TxOps)
			}
		})
	}
}
