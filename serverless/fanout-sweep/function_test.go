//go:build !wasip1

// The sweep delivers the copies a committed change still owes once nothing
// else will (oramahost/owed.go).
//
// RULE FOR THIS FILE: every assertion traces to that contract
// (oramahost.SweepOwed).
package main

import (
	"fmt"
	"os"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSweep_saysWhatItDelivered(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{
		`{"rows":[{"change_key":"k1","stuck":0}]}`,
		`{"rows":[]}`, // the jobs' lane: nothing due
		`{"rows":[{"part":"","topic":"user/m-1/feed","kind":"wake","event_type":"conversation.deleted","data":"","ids":"{}"}]}`,
	}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.RowsAffected = 1 // its attempt this run's to count

	ack := oh.RunMain(t, main, `{}`)

	if !strings.Contains(ack, `"drained":1`) || !strings.Contains(ack, `"failed":0`) {
		t.Fatalf("the run says what it delivered; got %s", ack)
	}
	oh.CommitWith(t, "DELETE FROM fanout_owed")
}

func TestSweep_aReadItCouldNotMakeIsNotAnEmptyRun(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{``}

	ack := oh.RunMain(t, main, `{}`)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) {
		t.Fatalf("could-not-read is said, never reported as nothing owed; got %s", ack)
	}
}

// The sweep is the one place owed jobs run, and a job judges its time against
// the function's timeout (oramahost.SweepTimeoutSeconds): the two must be one
// number, or a job starts a storage call the platform kills at its timeout.
func TestSweep_theTimeoutItsJobsAssumeIsTheFunctionsOwn(t *testing.T) {
	yaml, err := os.ReadFile("function.yaml")
	if err != nil {
		t.Fatal(err)
	}
	// MUTATION: the yaml's timeout changed alone (or the constant) — jobs
	// plan a run of a length the function does not have.
	if want := fmt.Sprintf("timeout: %d\n", oh.SweepTimeoutSeconds); !strings.Contains(string(yaml), want) {
		t.Fatalf("function.yaml must hold %q (oramahost.SweepTimeoutSeconds); got:\n%s", want, yaml)
	}
}
