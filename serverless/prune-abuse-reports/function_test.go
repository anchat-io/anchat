//go:build !wasip1

// prune-abuse-reports: a report goes with its sealed file, the file first; an
// open report past 20 hours wakes the reviewers again, once in 6 hours.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const fileID = "0123456789abcdef0123456789abcdef"

func pruning(t *testing.T, http string, reads ...string) {
	oh.ResetHost()
	oh.Host.ClockMs = 1764000000000
	if http != "" {
		oh.Host.HTTPResults = []string{http}
	}
	oh.Host.QueryResults = reads
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
}

const due = `{"rows":[{"report_id":"r1","sealed_file_id":"` + fileID + `"}]}`

func TestPrune_theFileGoesFirstThenTheRow(t *testing.T) {
	pruning(t, `{"status":200,"body":"{}"}`, due, `{"rows":[{"n":0}]}`)
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"deleted":1`) {
		t.Fatalf("deleted; got %s", out)
	}
	if len(oh.FileDeleteCalls) != 1 || oh.FileDeleteCalls[0] != fileID ||
		!strings.Contains(strings.Join(oh.Host.Logs, "\n"), "file="+fileID+" status=ok immediate=true") {
		t.Fatalf("an immediate delete of the file; got %v / %v", oh.FileDeleteCalls, oh.Host.Logs)
	}
	if !txHas("DELETE FROM abuse_reports") {
		t.Fatal("then the row")
	}
	// MUTATION: the budget never swept — a reporter's tag kept past the day it counts.
	if !txHas("DELETE FROM report_budget WHERE hour") {
		t.Fatal("the budget's old hours are swept")
	}
	// The retention read: 90 days closed, 180 open.
	if q := oh.Host.Queries[0]; !strings.Contains(q.Args, "1756224000000") || !strings.Contains(q.Args, "1748448000000") {
		t.Fatalf("90 and 180 days: %s", q.Args)
	}
}

func TestPrune_aFileThatWillNotGoKeepsItsRow(t *testing.T) {
	pruning(t, "", due, `{"rows":[{"n":0}]}`)
	oh.FileDeleteRefusedAs(fileID, "SERVICE_UNAVAILABLE")
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: the row deleted on a failed delete — a sealed file nothing names, kept for good.
	if !strings.Contains(out, `"kept":1`) || txHas("DELETE FROM abuse_reports") {
		t.Fatalf("kept; got %s", out)
	}
}

func TestPrune_theReminderWakesTheReviewersThenStamps(t *testing.T) {
	pruning(t, "", `{"rows":[]}`, `{"rows":[{"n":2}]}`, `{"rows":[{"user_id":"rev-1"}]}`)
	oh.Host.PushDevicesOf = func(userID, _ string) []oh.PushDevice {
		return []oh.PushDevice{{UserID: userID, TopicID: oh.TestTopicOf(userID, "d1"), Provider: "ntfy", Tag: oh.TestTagOf(userID, "d1")}}
	}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"reminded":2`) || len(oh.Host.Pushes) == 0 {
		t.Fatalf("reminded; got %s", out)
	}
	oh.AssertPushesContentFree(t, "rev-1")
	// MUTATION: no stamp — the reviewers woken every hour for the same report.
	if !txHas("UPDATE abuse_reports SET reminded_at") {
		t.Fatal("the reminded reports are stamped")
	}
	if q := oh.Host.Queries[1].Query; !strings.Contains(q, "reminded_at IS NULL OR reminded_at <= ?") {
		t.Fatalf("once in six hours: %s", q)
	}
}

func TestPrune_aWakeThatDidNotGoStampsNothing(t *testing.T) {
	pruning(t, "", `{"rows":[]}`, `{"rows":[{"n":1}]}`, "")
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"reminded":0`) || txHas("UPDATE abuse_reports SET reminded_at") {
		t.Fatalf("nothing stamped; got %s", out)
	}
}

// txHas: a statement holding fragment was sent in a transaction.
func txHas(fragment string) bool {
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, fragment) {
			return true
		}
	}
	return false
}

// The host's cap on an invocation's storage calls leaves the rest for the next run, said as kept,
// never as a file that would not go.
func TestPrune_theInvocationsStorageCapKeepsTheRestQuietly(t *testing.T) {
	pruning(t, "", due, `{"rows":[{"n":0}]}`)
	oh.FileDeleteRefusedAs(fileID, "RATE_LIMITED")
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: RATE_LIMITED read as a failed delete — logged as a file that was not deleted.
	if !strings.Contains(out, `"kept":1`) || txHas("DELETE FROM abuse_reports") ||
		strings.Contains(strings.Join(oh.Host.Logs, "\n"), "was not deleted") {
		t.Fatalf("kept quietly; got %s / %v", out, oh.Host.Logs)
	}
}
