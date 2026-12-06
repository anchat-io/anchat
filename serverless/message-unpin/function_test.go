//go:build !wasip1

// message.unpin runs once, however often the outbox sends it: its request key is the outbox row's nonce, one
// commit holds the unpin, its event and its record, and a request found
// recorded — right after auth, before the admin gate — is answered as it was
// without writing again, so it never removes a pin made again in between.
//
// RULE FOR THIS FILE: every assertion traces to that contract. The builder's
// own SQL is executed in tests/specs/client-write-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const unpin = `{"conversation_id":"c-1","message_id":"m-1","unpinned_by":"user-1","nonce":"n-1","base_seq":7}`

const finished = `[{"user_id":"user-1","is_active":1}]`

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestUnpin_isOneCommitAnsweredAtItsRecordedSeq(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `[{"conversation_type":"GROUP"}]`, `[{"role":"ADMIN"}]`}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, unpin)

	// MUTATION: the delete written apart, before the commit — a failure in
	// between leaves the unpin without its record, and a retry unpins again
	// over a pin made since.
	ops := oh.CommitWith(t, "DELETE FROM message_pins", "INSERT INTO events", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("message.unpin", "user-1", "n-1")) {
		t.Fatalf("the record is the caller's own key for this unpin, got %s", got)
	}
	if got := oh.ArgsOf(ops, "DELETE FROM message_pins"); got != "[[c-1 m-1 "+oh.RecordKey("message.unpin", "user-1", "n-1")+"]]" {
		t.Fatalf("the unpin removes that message's pin in that conversation, got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) ||
		!strings.Contains(ack, `"message_id":"m-1"`) || !strings.Contains(ack, `"conversation_id":"c-1"`) {
		t.Fatalf("the unpin is answered with the seq its record holds, got %s", ack)
	}
	// MUTATION: the conversation's wake published directly after the commit —
	// lost on a failure there, never sent again by a retry or the sweep.
	if !oh.HomeWakeOwed(ops, "conversation/c-1") {
		t.Fatalf("the commit owes the conversation its wake; got %v", ops)
	}
	// Judged like a pin, on the same value, and recorded as
	// its last decision.
	// MUTATION: the unpin left unjudged, or recording nothing.
	if bad := oh.DecidedBy(ops, "user-1", "conversation/c-1", "message-pin", "m-1", nil, 7); bad != "" {
		t.Fatal(bad)
	}
}

func TestUnpin_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `[{"conversation_type":"GROUP"}]`, `[{"role":"ADMIN"}]`}

	ack := oh.RunMain(t, main, strings.Replace(unpin, `,"base_seq":7`, "", 1))

	if !strings.Contains(ack, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an unpin without base_seq is refused and writes nothing, got %s", ack)
	}
}

func TestUnpin_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	// The unpin landed and its ack was lost; the message was pinned again and
	// the caller demoted since. Nothing past the record read is scripted: the
	// conversation read would fail (NOT_FOUND) if it ran.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, unpin), true, 4, `{"result":{"conversation_id":"c-1","message_id":"m-1","server_seq":4}}`),
		oh.NothingOwed,
	}

	ack := oh.RunMain(t, main, unpin)

	// MUTATION: BeginWrite moved after the admin gate — the demoted caller's
	// replay is refused AUTH_FORBIDDEN for an unpin that was made.
	// MUTATION: the digest leaves out message_id — the record no longer
	// matches the request it was made for.
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) ||
		!strings.Contains(ack, `"message_id":"m-1"`) {
		t.Fatalf("a replay is answered as it first was, got %s", ack)
	}
}

func TestUnpin_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	other := decoded(t, unpin)
	other.MessageID = "m-2"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, other, true, 4, `{"result":{"conversation_id":"c-1","message_id":"m-2","server_seq":4}}`)}

	ack := oh.RunMain(t, main, unpin)

	// MUTATION: the record's digest not compared with this request's (the
	// builder's answerRecorded) — an unpin of another message under this
	// nonce is answered as done, and never made.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing, got %s", ack)
	}
}

func TestUnpin_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished} // the record read fails

	ack := oh.RunMain(t, main, unpin)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, nothing written; got %s tx=%v", ack, oh.Host.TxOps)
	}
}

func TestUnpin_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `[{"conversation_type":"GROUP"}]`, `[{"role":"ADMIN"}]`}
	// No transaction answer scripted: the commit fails.

	ack := oh.RunMain(t, main, unpin)

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("a failed commit is refused retryably; got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced for an unpin that did not commit; publishes were %v", oh.Host.Publishes)
	}
}

func TestUnpin_withoutANonceIsRefusedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, `{"conversation_id":"c-1","message_id":"m-1","unpinned_by":"user-1"}`)

	// MUTATION: an empty nonce defaulted to the message id — every unpin of
	// this message by this caller shares one record, and the second is
	// answered as the first's success, its pin never removed.
	if !strings.Contains(ack, "request_key_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("it is refused before anything is written; ack %s tx %v", ack, oh.Host.TxOps)
	}
}

// Every gate the unpin had still refuses, and writes nothing.
func TestUnpin_gatesStillRefuse(t *testing.T) {
	cases := []struct {
		name, body, code string
		queries          []string
	}{
		// MUTATION: the unpinned_by == caller check removed.
		{"another's name", strings.Replace(unpin, `"unpinned_by":"user-1"`, `"unpinned_by":"user-2"`, 1),
			"AUTH_FORBIDDEN", []string{finished}},
		// MUTATION: the conversation read's emptiness unchecked.
		{"no conversation", unpin, "NOT_FOUND", []string{finished, oh.NoRecord, `[]`}},
		// MUTATION: the admin gate removed, or a participant gate brought back for
		// some type of conversation (the DM branch, gone).
		{"not an admin", unpin, "AUTH_FORBIDDEN", []string{finished, oh.NoRecord, `[{"conversation_type":"GROUP"}]`, `[]`}},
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
