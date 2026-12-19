//go:build !wasip1

// A change that released claims through its job (a vanish, or a clearing
// marked before "Free up space" released in its own commit) queues their files
// for erasure when the job runs: the claims its data names, by owner and
// release minute — never another owner's, never another minute's — and makes
// no storage call.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const namedClaim = `{"owner":"user-1","released_min":29879165}`

// owedWith is the owed job row, its data as the change recorded it.
func owedWith(data string) string {
	return `{"rows":[{"part":"","topic":"job","kind":"job","event_type":"storage.clear-attachments","data":` +
		fmt.Sprintf("%q", data) + `,"ids":"null"}]}`
}

// drain runs the job as the sweep does: the owed row, the marked rows (none).
func drain(t *testing.T, data string) error {
	t.Helper()
	oh.ResetHost()
	oh.Host.RowsAffected = 1
	oh.Host.QueryResults = []string{owedWith(data), `{"rows":[]}`}
	return oh.DrainOwedUpTo("k-1", 0, oh.NowMillis()+10*60*1000)
}

func TestClearJob_queuesTheClaimsItsChangeReleasedAndCallsNothing(t *testing.T) {
	if err := drain(t, namedClaim); err != nil {
		t.Fatal(err)
	}
	var queue string
	var args string
	for _, e := range oh.Host.Executes {
		if strings.Contains(e.Query, "INSERT INTO file_erasures") {
			queue, args = e.Query, e.Args
		}
	}
	// MUTATION: the owner or the minute dropped — another account's claims, or
	// claims released later, queued by this change.
	if !strings.Contains(queue, "user_id = ? AND released_min = ?") || !strings.Contains(args, `"user-1"`) ||
		!strings.Contains(args, "29879165") {
		t.Fatalf("the claims of this owner at this minute; got %s %s", queue, args)
	}
	// MUTATION: the job deleting files itself again.
	if len(oh.FileDeleteCalls) != 0 {
		t.Fatalf("no storage call; got %v", oh.FileDeleteCalls)
	}
	if !oh.Executed("DELETE FROM fanout_owed") {
		t.Fatalf("the job is done; executes %v", oh.Host.Executes)
	}
}

func TestClearJob_dataNamingNoOwnerQueuesNoClaim(t *testing.T) {
	if err := drain(t, "null"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: a job with no owner queueing every released claim.
	if oh.Executed("INSERT INTO file_erasures") {
		t.Fatalf("nothing queued; executes %v", oh.Host.Executes)
	}
}
