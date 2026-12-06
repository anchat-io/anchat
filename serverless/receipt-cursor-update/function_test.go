//go:build !wasip1

// A read cursor moves by POSITION — the message's `created_seq`, which the
// server assigned — never by `sent_at`, which the sender chooses (migrations
// 0067/0068). A date in the future used to freeze every reader's cursor on it.
//
// receipt.cursor.update runs once, however often the outbox sends it: one
// commit holds the own cursor, the published cursor where the reader is not
// hidden, the feed event, the copies it owes and its record, and only where the
// cursor moves forward. Whether the reader is hidden is decided by that commit's
// SQL, so these tests hold where the decision sits; the outcomes are executed
// in tests/specs/receipt-cursor-update-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const advance = `{"conversation_id":"c-1","user_id":"user-1","last_read_message_id":"m-5",` +
	`"timestamp":"2026-09-24T12:00:00.000Z"}`

const finished = `[{"user_id":"user-1","is_active":1}]`

var digest = cursorDigest{"c-1", "user-1", "m-5"}

// script: caller user-1, its record read (not made), a participant, the
// cursor's message m-5 at `position`; then the commit's answer. No settings
// read: the commit decides.
func script(position, tx string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{
		finished,
		oh.NoRecord,
		`[{"c":1}]`, // participant
		`[{"message_id":"m-5","created_seq":` + position + `}]`,
	}
	if tx != "" {
		oh.Host.TxResults = []string{tx}
	}
}

func cursorWrite(t *testing.T) oh.TxOp {
	t.Helper()
	ops := oh.CommitWith(t, "UPDATE conversation_participants")
	for _, op := range ops {
		if strings.Contains(op.SQL, "UPDATE conversation_participants") {
			return op
		}
	}
	return oh.TxOp{}
}

// owedTo: the owed insert whose arguments name `topic`, other than a home wake.
func owedTo(ops []oh.TxOp, topic string) (oh.TxOp, bool) {
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && !strings.Contains(op.SQL, "SELECT ?, ?, ?, 'wake'") &&
			strings.Contains(oh.ArgsOf([]oh.TxOp{op}, ""), topic) {
			return op, true
		}
	}
	return oh.TxOp{}, false
}

func TestAdvance_isOneCommitHomedOnTheReadersFeed(t *testing.T) {
	script("41", oh.TxAuto)

	out := oh.RunMain(t, main, advance)

	// MUTATION: the conversation copy, the badge push or the record outside the
	// cursor's commit — a failure in between loses them for good.
	ops := oh.CommitWith(t, "UPDATE conversation_participants", "INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("receipt.cursor.update", "user-1",
		oh.RequestKey("c-1", "user-1", "cursor", "m-5"))) {
		t.Fatalf("the record is the caller's own key for this cursor, got %s", got)
	}
	// MUTATION: the home put back on the conversation topic — a hidden read
	// takes a seq there, and every member sees the gap.
	if !oh.HomeWakeOwed(ops, "user/user-1/feed") || oh.HomeWakeOwed(ops, "conversation/c-1") {
		t.Fatalf("the commit is homed on the reader's feed, whoever reads; ops were %v", ops)
	}
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"server_seq":9`) || !strings.Contains(out, `"advanced":true`) {
		t.Fatalf("the advance is answered at its recorded seq, got %s", out)
	}
	if strings.Contains(out, "ghost_trail") {
		t.Fatalf("the answer says nothing of Ghost Trail; got %s", out)
	}
}

func TestAdvance_isGuardedByPositionNotDate(t *testing.T) {
	script("41", oh.TxAuto)
	oh.RunMain(t, main, advance)

	w := cursorWrite(t)
	ops := oh.CommitWith(t, "UPDATE conversation_participants")
	rec := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the guard dropped — an advance that moves nothing is
	// announced, copied and pushed (Apple's ~30/h silent-push budget).
	if !strings.Contains(rec, "? > last_read_seq") || !strings.Contains(oh.ArgsOf(ops, "INSERT INTO idempotency_log"), " 41 ") {
		t.Fatalf("the guard compares the stored position with the new one, got %s", rec)
	}
	if !strings.Contains(w.SQL, "last_read_seq = ?") || !strings.Contains(w.SQL, "applied = 1") || strings.Contains(w.SQL, "sent_at") {
		t.Fatalf("the cursor stores its position, waits on the guard, and no sender-chosen time decides it; got %s", w.SQL)
	}
	if got := oh.ArgsOf(ops, "UPDATE conversation_participants"); !strings.HasPrefix(got, "[[m-5 41 ") {
		t.Fatalf("the position written is the message's created_seq; got %s", got)
	}
}

// The own cursor always advances, the published one only where the commit
// finds the reader not hidden, and the membership's seq is not a read's.
func TestAdvance_theOwnCursorAlwaysMovesThePublishedOneWhereNotHidden(t *testing.T) {
	script("41", oh.TxAuto)
	oh.RunMain(t, main, advance)

	w := cursorWrite(t)
	hidden := oh.HiddenIn("user-1", "c-1")
	own := w.SQL[:strings.Index(w.SQL, "published_read_message_id")]
	// MUTATION: the own cursor written under the hidden test — a Ghost Trail
	// reader's other devices and their badge never learn the read.
	if strings.Contains(own, "CASE") || !strings.Contains(own, "last_read_message_id = ?") {
		t.Fatalf("the own cursor is written whoever reads; got %s", w.SQL)
	}
	// MUTATION: the CASE dropped from the published SET — a hidden read is
	// served to every peer from the next backfill on.
	if strings.Count(w.SQL, "CASE WHEN "+hidden.SQL) != 2 || !oh.HoldsCond([]oh.TxOp{w}, hidden) {
		t.Fatalf("each published column is kept as it was where the reader is hidden; got %s %v", w.SQL, w.Args)
	}
	// MUTATION: the read stamps the row's server_seq or its read time.
	if strings.Contains(w.SQL, "server_seq") || strings.Contains(w.SQL, "last_read_at") {
		t.Fatalf("a read moves neither the membership's seq nor stores a time; got %s", w.SQL)
	}
}

// Live "Seen by": the conversation's copy is owed only where the same commit
// finds the reader not hidden.
func TestAdvance_theConversationIsToldOnlyWhereTheReaderIsNotHidden(t *testing.T) {
	script("41", oh.TxAuto)
	oh.RunMain(t, main, advance)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed")
	conv, ok := owedTo(ops, "conversation/c-1")
	// MUTATION: the conversation's copy made unconditional — a Ghost Trail
	// reader shows up live in "Seen by".
	if !ok || !strings.Contains(conv.SQL, "WHERE NOT "+oh.HiddenInSQL("?", "?")) ||
		!oh.HoldsCond([]oh.TxOp{conv}, oh.HiddenIn("user-1", "c-1")) {
		t.Fatalf("the conversation's copy is selected by the reader not being hidden; got %v", conv)
	}
	if !strings.Contains(oh.ArgsOf([]oh.TxOp{conv}, ""), " event receipt.cursor.advanced ") {
		t.Fatalf("the conversation's copy is the event itself, appended in the commit; got %v", conv.Args)
	}
}

// THE BADGE CLEARS UNDER GHOST TRAIL. The account's other devices take down a
// read chat's notifications by the badge sync, which finds this read's event on
// the reader's own feed. Both are written whoever reads: a privacy fix that once
// skipped the own write under Ghost Trail left the badge climbing by one per
// message for good.
func TestAdvance_underGhostTrailTheBadgeSyncAndTheFeedEventStillGo(t *testing.T) {
	script("41", oh.TxAuto)
	oh.RunMain(t, main, advance)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed", "INSERT INTO events")
	badge, ok := owedTo(ops, "badges:cursor-advanced")
	// MUTATION: the badge push owed only where the reader is not hidden — a
	// public group read on one device under Ghost Trail stays notified on the
	// account's other devices.
	if !ok || strings.Contains(badge.SQL, "ghost_trail") || !strings.Contains(oh.ArgsOf([]oh.TxOp{badge}, ""), " publish receipt.cursor.advanced ") {
		t.Fatalf("the badge sync is owed whoever reads; got %v", badge)
	}
	// MUTATION: the feed event written under the hidden test — the badge sync
	// finds no read on the feed and sends nothing.
	for _, op := range ops {
		if strings.HasPrefix(strings.TrimSpace(op.SQL), "INSERT INTO events") && strings.Contains(oh.ArgsOf([]oh.TxOp{op}, ""), "user/user-1/feed") &&
			strings.Contains(op.SQL, "ghost_trail") {
			t.Fatalf("the feed event is written whoever reads; got %s", op.SQL)
		}
	}
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO events"), "user/user-1/feed") {
		t.Fatalf("the read is on the reader's feed; ops %v", ops)
	}
}

// The decision is the commit's: no settings read before it, so a flag that
// turns on between the request and the commit is the flag obeyed, and a failed
// read is a failed commit, retried — never "not hidden".
func TestAdvance_noHiddenDecisionIsReadBeforeTheCommit(t *testing.T) {
	script("41", oh.TxAuto)
	oh.RunMain(t, main, advance)

	// MUTATION: the decision read before the commit (the old settings and
	// exception reads) and applied in it.
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "user_settings") || strings.Contains(q.Query, "conversation_privacy_exceptions") {
			t.Fatalf("nothing about Ghost Trail is read outside the commit; got %s", q.Query)
		}
	}
}

func TestAdvance_tellsOtherDevicesWhereTheCursorStandsAndNotWhen(t *testing.T) {
	script("41", oh.TxAuto)
	oh.RunMain(t, main, advance)
	ops := oh.CommitWith(t, "INSERT INTO events")
	got := oh.ArgsOf(ops, "INSERT INTO events")
	if !strings.Contains(got, `"last_read_seq":41`) {
		t.Fatalf("a device without the message places the cursor from the event; got %s", got)
	}
	// MUTATION: the device's stamp put back in the event — every peer learns
	// when the member read.
	if strings.Contains(got, `"timestamp"`) || strings.Contains(oh.ArgsOf(ops, "INSERT INTO fanout_owed"), `"timestamp"`) {
		t.Fatalf("no read time is sent; got %s", got)
	}
}

func TestAdvance_aCursorThatDoesNotMoveIsDoneWithNoSeqAndTellsNobody(t *testing.T) {
	script("41", oh.TxAutoRefused)

	out := oh.RunMain(t, main, advance)

	// MUTATION: the refusal answered as a refusal — the outbox row of a cursor
	// another device already moved past is left FAILED.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"advanced":false`) || strings.Contains(out, "server_seq") {
		t.Fatalf("a cursor that does not move is done, advanced false, no seq; got %s", out)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nobody is told; publishes were %v", oh.Host.Publishes)
	}
}

func TestAdvance_refusesAMessageWithNoPosition(t *testing.T) {
	script("null", oh.TxAuto)
	out := oh.RunMain(t, main, advance)
	if !strings.Contains(out, `"SERVER_ERROR"`) || oh.Wrote() {
		t.Fatalf("a cursor placed on an unplaced message would lose its position; got %s", out)
	}
}

func TestAdvance_aRequestMadeAlreadyIsAnsweredAsItWasFromACallerWhoLeft(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, digest, true, 4, `{"result":{"advanced":true,"server_seq":4}}`), oh.NothingOwed, `[]`}

	// The same cursor, sent again with a new timestamp (reconcileReadState).
	out := oh.RunMain(t, main, strings.Replace(advance, "12:00", "13:00", 1))

	// MUTATION: the timestamp digested — the reconcile's re-send is refused
	// CONFLICT and left FAILED; or the record read removed, or put after the
	// membership gate — refused AUTH_FORBIDDEN.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"server_seq":4`) || strings.Count(out, `"ok":`) != 1 {
		t.Fatalf("a replay is answered once, as it was; got %s", out)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestAdvance_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished} // the record read fails

	out := oh.RunMain(t, main, advance)

	// MUTATION: a failed read taken for "not made".
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, nothing written; got %s", out)
	}
}

func TestAdvance_gatesStillRefuse(t *testing.T) {
	// MUTATION: the membership gate removed.
	script("41", oh.TxAuto)
	oh.Host.QueryResults[2] = `[]`
	if out := oh.RunMain(t, main, advance); !strings.Contains(out, `"AUTH_FORBIDDEN"`) || oh.Wrote() {
		t.Fatalf("a non-participant moves no cursor, got %s", out)
	}
	// MUTATION: the message gate removed — a cursor on another conversation's
	// message compares two unrelated counters.
	script("41", oh.TxAuto)
	oh.Host.QueryResults[3] = `[]`
	if out := oh.RunMain(t, main, advance); !strings.Contains(out, `"VALIDATION_FAILED"`) || oh.Wrote() {
		t.Fatalf("a message elsewhere is refused, got %s", out)
	}
}
