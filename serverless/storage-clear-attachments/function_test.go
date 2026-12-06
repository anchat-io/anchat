//go:build !wasip1

// storage.clear-attachments frees what existed when it was asked, however
// often the outbox sends it: one commit marks the caller's
// attachments pinned by the request's time — and by the database's clock —
// and owes the job that frees them (oramahost/jobs.go), which only the sweep
// runs; a later send is answered as the first was. The statements are
// executed in tests/specs/storage-clear-sql.test.ts (vectors_test.go).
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
	oh.Host.Secrets["STORAGE_GATEWAY_URL"] = "https://gw.test"
	oh.Host.Secrets["STORAGE_NS_API_KEY"] = "ak_test:anchat"
	for i := 0; i < 8; i++ {
		oh.Host.HTTPResults = append(oh.Host.HTTPResults, `{"status":200,"body":"{\"access_token\":\"t\"}"}`)
	}
	oh.Host.QueryResults = append([]string{finished}, reads...)
}

// owedJob: what the write owes once it committed — its job.
const owedJob = `{"rows":[{"part":"","topic":"job","kind":"job","event_type":"storage.clear-attachments","data":"null","ids":"null"}]}`

func TestClear_marksWhatExistedAndOwesItsJobInOneCommit(t *testing.T) {
	asCaller(oh.NoRecord, owedJob)
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, clear)

	ops := oh.CommitWith(t, "SET clearing_key = ?", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	mark := oh.SQLOf(ops, "SET clearing_key = ?")
	// MUTATION: the bound dropped — a retry frees what was sent after the tap;
	// the database's clock dropped — a phone clock ahead frees what was sent
	// after the tap the first time.
	if !strings.Contains(mark, "MIN(?, unixepoch('now') * 1000)") ||
		!strings.Contains(oh.ArgsOf(ops, "SET clearing_key = ?"), fmt.Sprint(float64(requestedMs))) {
		t.Fatalf("marked by the request's time and the database's clock; got %s", mark)
	}
	// MUTATION: the sender filter dropped — the caller frees others' media.
	if !strings.Contains(mark, "m.sender_id = ?") {
		t.Fatalf("only the caller's own attachments; got %s", mark)
	}
	// MUTATION: released rows marked again — a second tap announces
	// them a second time.
	if !strings.Contains(mark, "ma.unpinned_at IS NULL") {
		t.Fatalf("a row already released is not marked again; got %s", mark)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO fanout_owed"); !strings.Contains(got, "storage.clear-attachments") {
		t.Fatalf("the job is owed in the commit; got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("answered once the commit committed, got %s", ack)
	}
	// MUTATION: the job run before the answer — the request waits on 15-26 s
	// storage calls, its client kills it at 30 s having recorded nothing, and
	// every retry begins again. The job is the sweep's.
	assertJobNotRun(t)
}

// assertJobNotRun: the request answered without reading what is marked or
// calling the storage network, and left its job owed.
func assertJobNotRun(t *testing.T) {
	t.Helper()
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "WHERE ma.clearing_key = ?") {
			t.Fatalf("the job does not run in the request; queries %v", oh.Host.Queries)
		}
	}
	if len(oh.Host.HTTPCalls) != 0 || oh.Executed("DELETE FROM fanout_owed") {
		t.Fatalf("no storage call, the job still owed; calls=%v executes=%v", oh.Host.HTTPCalls, oh.Host.Executes)
	}
}

func TestClear_aRequestMadeAlreadyMarksNothingNewAndLeavesItsJobToTheSweep(t *testing.T) {
	asCaller(oh.RecordedRow(t, decoded(t), true, 0, `{"result":{}}`), owedJob)

	ack := oh.RunMain(t, main, clear)

	// MUTATION: a later send marking again — it frees what was sent since.
	if oh.Executed("clearing_key = ?") || len(oh.Host.TxOps) != 0 {
		for _, op := range oh.Host.TxOps {
			if strings.Contains(op, "SET clearing_key") {
				t.Fatalf("a later send marks nothing; tx %v", oh.Host.TxOps)
			}
		}
	}
	// MUTATION: a retry running the job inline — the long request starves the
	// device's socket as the first did.
	assertJobNotRun(t)
	if !strings.Contains(ack, `"deduped":true`) {
		t.Fatalf("it answers as the first send was; got %s", ack)
	}
}

// A DM's and a private group's files are the caller's claims,
// not message_attachments rows; "Free up space" releases them in its one
// commit, beside the mark, for prune-attachments to unpin.
func TestClear_releasesTheCallersOwnFileClaimsInTheSameCommit(t *testing.T) {
	asCaller(oh.NoRecord, owedJob)
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, clear)

	// MUTATION: the claims released in a commit of their own (or not at all) —
	// Free up space frees no DM file, or frees them without its record.
	ops := oh.CommitWith(t, "SET clearing_key = ?", "UPDATE file_claims SET released_min = ?",
		"INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	release := oh.SQLOf(ops, "UPDATE file_claims")
	// MUTATION: the user filter dropped — the caller frees others' files.
	// MUTATION: `released_min IS NULL` dropped — a second release moves the
	// first minute.
	for _, want := range []string{"user_id = ?", "released_min IS NULL", "MIN(?, unixepoch('now') * 1000)"} {
		if !strings.Contains(release, want) {
			t.Fatalf("the release lacks %q; got %s", want, release)
		}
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
	// The unpin is prune-attachments', never the request's.
	assertJobNotRun(t)
}

func TestClear_aSecondSendReleasesNoClaimAgain(t *testing.T) {
	asCaller(oh.RecordedRow(t, decoded(t), true, 0, `{"result":{}}`), owedJob)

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
