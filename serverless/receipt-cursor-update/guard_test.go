//go:build !wasip1

// A read that failed is never taken for an answer, and the cursor is an
// accepted member's, judged in its commit. Executed in
// tests/specs/receipt-cursor-update-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// MUTATION: a failed message read answered "not found", for good (old code).
func TestAdvance_aMessageReadThatFailedIsRetryable(t *testing.T) {
	script("41", oh.TxAuto)
	oh.Host.QueryResults[3] = ""

	out := oh.RunMain(t, main, advance)

	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) || oh.Wrote() {
		t.Fatalf("refused retryably, nothing written; got %s", out)
	}
}

// MUTATION: the guard without the membership — a member removed after the
// early read moves the cursor and tells the conversation (old code).
func TestAdvance_theCommitJudgesTheMembership(t *testing.T) {
	script("41", oh.TxAuto)
	oh.RunMain(t, main, advance)
	ops := oh.CommitWith(t, "UPDATE conversation_participants")
	if !oh.HoldsCond(ops, oh.MemberStands("c-1", "user-1")) {
		t.Fatalf("the guard judges the reader's membership; ops were %v", ops)
	}
}

// The device's stamp is ignored: an old build that sends one in any shape is
// not refused for it.
func TestAdvance_theTimestampIsIgnored(t *testing.T) {
	for _, at := range []string{"9999-12-31T00:00:00.000Z", "garbage"} {
		script("41", oh.TxAuto)
		body := strings.Replace(advance, "2026-09-24T12:00:00.000Z", at, 1)
		// MUTATION: the stamp validated or stored again.
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"advanced":true`) ||
			strings.Contains(oh.ArgsOf(oh.CommitWith(t, "UPDATE conversation_participants"), ""), at) {
			t.Fatalf("%q: accepted and never written; got %s", at, out)
		}
	}
}
