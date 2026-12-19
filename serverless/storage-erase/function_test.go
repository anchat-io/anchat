//go:build !wasip1

// storage-erase is a lane of the erase queue (oramahost/erasures.go): it takes
// no input, erases what is due, and says a read it could not make.
//
// RULE FOR THIS FILE: every case traces to that contract.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestErase_nothingDueIsAnAnsweredNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[{"live":0,"due":0}]}`}
	oh.Host.ExecuteResults = []string{`{"rows_affected":0}`}
	ack := oh.RunMain(t, main, `{}`)
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"erased":0`) {
		t.Fatalf("done, nothing erased; got %s", ack)
	}
	// MUTATION: a lane started with nothing due — invocations for nothing.
	if len(oh.Host.AsyncInvokes) != 0 {
		t.Fatalf("no lane started; invokes %v", oh.Host.AsyncInvokes)
	}
}

func TestErase_aLeaseItCouldNotTakeIsAnError(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[{"live":0,"due":0}]}`}
	oh.Host.ExecuteResults = []string{`not json`}
	ack := oh.RunMain(t, main, `{}`)
	// MUTATION: a failed lease read as "nothing due" — a queue that never drains,
	// said nowhere.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) {
		t.Fatalf("said; got %s", ack)
	}
}
