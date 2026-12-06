//go:build !wasip1

// The right to delete is judged in the commit and the
// deletion's time is a client stamp of one shape. Executed in
// tests/specs/message-delete-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// MUTATION: the guard without the sender-or-admin right — an admin demoted
// after the early read deletes a member's message anyway (old code).
func TestDelete_theCommitJudgesTheRightToDelete(t *testing.T) {
	deletes()

	oh.RunMain(t, main, del)

	ops := oh.CommitWith(t, "UPDATE messages")
	if !oh.HoldsCond(ops, oh.AdminStands("c-1", "user-1")) || !strings.Contains(oh.SQLOf(ops, "INSERT INTO idempotency_log"), "AND sender_id = ?") {
		t.Fatalf("the guard judges the sender or an admin's role; ops were %v", ops)
	}
}

// MUTATION: deleted_at stored on the row and sent to every member as given.
func TestDelete_aDeletedAtNotAsTheClientStampsItIsRefused(t *testing.T) {
	for _, at := range []string{"9999-12-31T00:00:00.000Z", "now"} {
		deletes()
		body := strings.Replace(del, "2026-10-20T12:00:00.000Z", at, 1)
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"VALIDATION_FAILED"`) {
			t.Fatalf("%q: refused for good; got %s", at, out)
		}
		wroteNothing(t)
	}
}
