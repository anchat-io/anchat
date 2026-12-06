//go:build !wasip1

// The clearing's own job — fanout-sweep's, under its deadline
// and the owed-job back-off — also unpins the file claims its request
// released, named in the job's data by owner and release minute: each claim's
// object (a file, or a thumbnail, a claim of its own) unless something else
// holds it, the claim deleted once its unpin is
// confirmed. A failure leaves the claim and the job owed.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	claimFile  = "0123456789abcdef0123456789abcdef"
	claimThumb = "fedcba9876543210fedcba9876543210"
	minute     = 29879165
)

// owedWith is the owed job row, its data as the request recorded it.
func owedWith(data string) string {
	return `{"rows":[{"part":"","topic":"job","kind":"job","event_type":"storage.clear-attachments","data":` +
		fmt.Sprintf("%q", data) + `,"ids":"null"}]}`
}

const (
	noRows     = `{"rows":[]}`
	notInUse   = `{"rows":[{"n":0}]}`
	inUse      = `{"rows":[{"n":1}]}`
	namedClaim = `{"owner":"user-1","released_min":29879165}`
)

func oneClaim() string {
	return `{"rows":[{"file_id":"` + claimFile + `","attachment_id":"c1"}]}`
}

// twoClaims is a video's file and its frame, two claims, in the page's file id order.
func twoClaims() string {
	return `{"rows":[{"file_id":"` + claimThumb + `","attachment_id":"c1t"},{"file_id":"` + claimFile + `","attachment_id":"c1"}]}`
}

// drain runs the job as the sweep does: the owed row, the marked rows' page
// and release read (none), then `reads`.
func drain(t *testing.T, data string, reads ...string) error {
	t.Helper()
	oh.Host.QueryResults = append([]string{owedWith(data), noRows, noRows}, reads...)
	return oh.DrainOwedUpTo("k-1", 0, oh.NowMillis()+10*60*1000)
}

func unpins() []string {
	var out []string
	for _, c := range oh.Host.HTTPCalls {
		if strings.Contains(c.URL, "/v1/storage/files/") {
			out = append(out, c.Method+" "+strings.TrimPrefix(c.URL, "https://gw.test/v1/storage/files/"))
		}
	}
	return out
}

func TestClear_theRequestNamesTheClaimsItReleasedInItsJob(t *testing.T) {
	asCaller(oh.NoRecord, owedJob)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, clear)
	ops := oh.CommitWith(t, "UPDATE file_claims", "INSERT INTO fanout_owed")
	// MUTATION: the job's data dropped, or a minute other than the release's —
	// the job unpins nothing, and the claims wait an hour for the prune.
	want := fmt.Sprintf(`{"owner":"user-1","released_min":%d}`, oh.NowMinute())
	if got := oh.ArgsOf(ops, "INSERT INTO fanout_owed"); !strings.Contains(got, want) {
		t.Fatalf("the job names the owner and the release minute %s; got %s", want, got)
	}
	if got := oh.ArgsOf(ops, "UPDATE file_claims"); !strings.Contains(got, fmt.Sprint(float64(oh.NowMinute()))) {
		t.Fatalf("released at the minute the job names; got %s", got)
	}
}

func TestClear_theJobUnpinsEachClaimsObjectAndDeletesTheClaims(t *testing.T) {
	asCaller()
	if err := drain(t, namedClaim, twoClaims(), notInUse, notInUse); err != nil {
		t.Fatal(err)
	}
	var page oh.SQLCall
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "SELECT file_id, attachment_id FROM file_claims") {
			page = q
		}
	}
	// MUTATION: the owner or the minute dropped from the read — the job frees
	// another account's files, or claims this request never released.
	if !strings.Contains(page.Query, "user_id = ? AND released_min = ?") ||
		page.Args != fmt.Sprintf(`["user-1",%d,"",20]`, minute) {
		t.Fatalf("the claims this request released; got %q %s", page.Query, page.Args)
	}
	// MUTATION: a scheduled unpin — the privacy delete leaves the blob fetchable.
	if got := unpins(); fmt.Sprint(got) != fmt.Sprint([]string{
		"DELETE " + claimThumb + "?immediate=true", "DELETE " + claimFile + "?immediate=true"}) {
		t.Fatalf("each claim's object, at once; got %v", got)
	}
	// MUTATION: a claim left standing — releasing_bytes never falls.
	deleted := 0
	for _, e := range oh.Host.Executes {
		if strings.Contains(e.Query, "DELETE FROM file_claims WHERE file_id = ? AND attachment_id = ?") {
			deleted++
		}
	}
	if deleted != 2 {
		t.Fatalf("both claims deleted once unpinned; executes %v", oh.Host.Executes)
	}
	if !oh.Executed("DELETE FROM fanout_owed") {
		t.Fatalf("the job done; executes %v", oh.Host.Executes)
	}
}

func TestClear_aFileHeldElsewhereStaysPinnedAndItsClaimGoes(t *testing.T) {
	asCaller()
	if err := drain(t, namedClaim, twoClaims(), notInUse, inUse); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the in-use check dropped — another's file evicted cluster-wide.
	if got := unpins(); len(got) != 1 || !strings.Contains(got[0], claimThumb) {
		t.Fatalf("only the thumbnail's claim unpinned; got %v", got)
	}
	if !oh.Executed("DELETE FROM file_claims") {
		t.Fatal("the claim goes, the file stays its holder's")
	}
}

func TestClear_aFailedUnpinKeepsTheClaimAndTheJobOwed(t *testing.T) {
	asCaller()
	// The storage session held already, so the first call is the unpin itself.
	oh.StorageTokenExchanged(t)
	oh.Host.HTTPResults = []string{`{"status":500,"body":"no"}`, `{"status":500,"body":"no"}`, `{"status":500,"body":"no"}`}
	err := drain(t, namedClaim, oneClaim(), notInUse)
	// MUTATION: the failure swallowed — the job is deleted, no back-off, no
	// give-up, and the claim is never retried by it.
	if err == nil {
		t.Fatal("the failure is the job's answer, for its back-off")
	}
	if oh.Executed("DELETE FROM file_claims") || oh.Executed("DELETE FROM fanout_owed") {
		t.Fatalf("claim and job kept; executes %v", oh.Host.Executes)
	}
}

func TestClear_aCouldNotTellIsAFailureNeverAnUnpin(t *testing.T) {
	asCaller()
	if err := drain(t, namedClaim, oneClaim(), `not json`); err == nil {
		t.Fatal("could not tell is a failure")
	}
	if len(unpins()) != 0 || oh.Executed("DELETE FROM file_claims") {
		t.Fatalf("nothing unpinned or deleted; calls %v", oh.Host.HTTPCalls)
	}
}

func TestClear_aJobThatNamesNoClaimsReadsNone(t *testing.T) {
	asCaller()
	if err := drain(t, "null"); err != nil {
		t.Fatal(err)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "SELECT file_id, attachment_id FROM file_claims") {
			t.Fatalf("no claim read; got %q", q.Query)
		}
	}
}
