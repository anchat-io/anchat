//go:build !wasip1

// storage.clear-attachments frees what existed when it was asked, however
// often the outbox sends it: one commit releases the caller's attachments
// pinned by the request's time — and by the database's clock — and its claims,
// announces each row, queues every file for erasure (oramahost/erasures.go) and
// starts the eraser; the request never calls the storage network. A later send
// is answered as the first was. The statements are executed in
// tests/specs/storage-clear-sql.test.ts (vectors_test.go).
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const requestedAt = "2026-10-23T10:00:00.000Z"

const clear = `{"nonce":"n-1","requested_at":"` + requestedAt + `"}`

const finished = `[{"user_id":"user-1","is_active":1}]`

var requestedMs, _ = oh.ParseStrictTime(requestedAt)

func decoded(t *testing.T) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(clear), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func asCaller(reads ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = append([]string{finished}, reads...)
}

// owedKick: what the write owes once it committed and the drain delivers — the
// kick that starts the eraser.
const owedKick = `{"rows":[{"part":"","topic":"storage:erase","kind":"publish","event_type":"storage.erase","data":"{}","ids":"null"}]}`

func TestClear_releasesWhatExistedAndQueuesItsFilesInOneCommit(t *testing.T) {
	asCaller(oh.NoRecord, owedKick)
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}

	ack := oh.RunMain(t, main, clear)

	ops := oh.CommitWith(t, "SET clearing_key = ?, unpinned_at", "INSERT INTO file_erasures",
		"UPDATE file_claims SET released_min = ?", "INSERT INTO fanout_owed", "SET clearing_key = NULL",
		"INSERT INTO idempotency_log")
	mark := oh.SQLOf(ops, "SET clearing_key = ?, unpinned_at")
	// MUTATION: the bound dropped — a retry frees what was sent after the tap;
	// the database's clock dropped — a phone clock ahead frees what was sent
	// after the tap the first time.
	if !strings.Contains(mark, "MIN(?, unixepoch('now') * 1000)") ||
		!strings.Contains(oh.ArgsOf(ops, "SET clearing_key = ?, unpinned_at"), fmt.Sprint(float64(requestedMs))) {
		t.Fatalf("released by the request's time and the database's clock; got %s", mark)
	}
	// MUTATION: the sender filter dropped — the caller frees others' media.
	if !strings.Contains(mark, "m.sender_id = ?") {
		t.Fatalf("only the caller's own attachments; got %s", mark)
	}
	// What it releases is what storage-usage shows, from the one text.
	// MUTATION: a hand-written WHERE that drifts from the rows the card counts.
	if !strings.Contains(mark, oh.HeldAttachmentRowsSQL) {
		t.Fatalf("the mark reads oh.HeldAttachmentRowsSQL; got %s", mark)
	}
	// MUTATION: released rows marked again — a second tap announces them a
	// second time.
	if !strings.Contains(mark, "ma.unpinned_at IS NULL") {
		t.Fatalf("a row already released is not marked again; got %s", mark)
	}
	// The order the commit reads its own writes in: the mark, the rows' files
	// queued from it, the claims released, their files queued; the mark cleared
	// last, after the events were owed from it.
	at := func(fragment string) int {
		for i, op := range ops {
			if strings.Contains(op.SQL, fragment) {
				return i
			}
		}
		return -1
	}
	markAt, rowsQueued := at("SET clearing_key = ?, unpinned_at"), at("FROM message_attachments WHERE clearing_key = ?")
	claimsAt, claimsQueued := at("UPDATE file_claims SET released_min"), at("FROM file_claims WHERE user_id = ? AND released_min = ?")
	eventsAt, cleared := at("INSERT INTO fanout_owed"), at("SET clearing_key = NULL")
	// MUTATION: any of them out of order — a queue or an event read from a mark
	// not yet written or already cleared: a released file nobody erases, or a
	// row no device is told of.
	if !(markAt < rowsQueued && claimsAt < claimsQueued && markAt < eventsAt && eventsAt < cleared && rowsQueued < cleared) || markAt < 0 {
		t.Fatalf("mark %d, rows queued %d, claims %d, queued %d, events %d, cleared %d", markAt, rowsQueued, claimsAt, claimsQueued, eventsAt, cleared)
	}
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("answered once the commit committed, got %s", ack)
	}
	// MUTATION: the kick not sent — the files wait for the eraser's next minute.
	kicked := false
	for _, p := range oh.Host.Publishes {
		kicked = kicked || p.Topic == oh.EraseKickTopic
	}
	if !kicked {
		t.Fatalf("the eraser is started; publishes %v", oh.Host.Publishes)
	}
	// MUTATION: a delete made before the answer — the request waits on the
	// storage network, is killed at its 30 s, and every retry begins again.
	assertJobNotRun(t)
}

// assertJobNotRun: the request answered without calling the storage network.
func assertJobNotRun(t *testing.T) {
	t.Helper()
	if len(oh.Host.HTTPCalls) != 0 || len(oh.FileDeleteCalls) != 0 || len(oh.ObjectDeleteCalls) != 0 {
		t.Fatalf("no storage call in the request; calls=%v deletes=%v", oh.Host.HTTPCalls, oh.FileDeleteCalls)
	}
}

func TestClear_aRequestMadeAlreadyMarksNothingNewAndLeavesItsJobToTheSweep(t *testing.T) {
	asCaller(oh.RecordedRow(t, decoded(t), true, 0, `{"result":{}}`), owedKick)

	ack := oh.RunMain(t, main, clear)

	// MUTATION: a later send marking again — it frees what was sent since.
	if oh.Executed("clearing_key = ?") || len(oh.Host.TxOps) > 1 {
		for _, op := range oh.Host.TxOps {
			if strings.Contains(op, "SET clearing_key") {
				t.Fatalf("a later send marks nothing; tx %v", oh.Host.TxOps)
			}
		}
	}
	assertJobNotRun(t)
	if !strings.Contains(ack, `"deduped":true`) {
		t.Fatalf("it answers as the first send was; got %s", ack)
	}
}

// A DM's and a private group's files are the caller's claims,
// not message_attachments rows; "Free up space" releases them in its one
// commit, beside the mark, and queues their files.
func TestClear_releasesTheCallersOwnFileClaimsInTheSameCommit(t *testing.T) {
	asCaller(oh.NoRecord, owedKick)
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, clear)

	// MUTATION: the claims released in a commit of their own (or not at all) —
	// Free up space frees no DM file, or frees them without its record.
	ops := oh.CommitWith(t, "SET clearing_key = ?", "UPDATE file_claims SET released_min = ?",
		"INSERT INTO file_erasures", "INSERT INTO idempotency_log")
	release := oh.SQLOf(ops, "UPDATE file_claims")
	// MUTATION: the user filter dropped — the caller frees others' files.
	// MUTATION: `released_min IS NULL` dropped — a second release moves the
	// first minute.
	for _, want := range []string{"user_id = ?", "released_min IS NULL", "MIN(?, unixepoch('now') * 1000)"} {
		if !strings.Contains(release, want) {
			t.Fatalf("the release lacks %q; got %s", want, release)
		}
	}
	// MUTATION: a hand-written WHERE that drifts from the claims the card counts.
	if !strings.Contains(release, oh.HeldClaimWhereSQL) {
		t.Fatalf("the release reads oh.HeldClaimWhereSQL; got %s", release)
	}
	// MUTATION: the request's time dropped — a retry frees a file sent after
	// the tap.
	want := fmt.Sprint([]interface{}{float64(oh.NowMinute()), "user-1", float64(requestedMs)})
	if got := oh.ArgsOf(ops, "UPDATE file_claims"); got != "["+want+"]" {
		t.Fatalf("released this minute, the caller's, by the request's time; got %s want [%s]", got, want)
	}
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("answered once the commit committed, got %s", ack)
	}
	// The delete is storage-erase's, never the request's.
	assertJobNotRun(t)
}

func TestClear_aSecondSendReleasesNoClaimAgain(t *testing.T) {
	asCaller(oh.RecordedRow(t, decoded(t), true, 0, `{"result":{}}`), owedKick)

	ack := oh.RunMain(t, main, clear)

	// MUTATION: a later send releasing again — it frees files claimed since.
	if oh.Executed("file_claims") {
		t.Fatalf("a later send releases nothing; executes %v", oh.Host.Executes)
	}
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "file_claims") {
			t.Fatalf("a later send releases nothing; tx %v", oh.Host.TxOps)
		}
	}
	if !strings.Contains(ack, `"deduped":true`) {
		t.Fatalf("it answers as the first send was; got %s", ack)
	}
}

func TestClear_aBadTimeIsRefusedBeforeAnything(t *testing.T) {
	asCaller()
	ack := oh.RunMain(t, main, `{"nonce":"n-1","requested_at":"yesterday"}`)
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.Queries) != 0 {
		t.Fatalf("refused before any read; got %s", ack)
	}
}

func TestClear_aRecordItCouldNotReadIsRetryableAndWritesNothing(t *testing.T) {
	asCaller()
	ack := oh.RunMain(t, main, clear)
	if !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, writing nothing; got %s", ack)
	}
}
