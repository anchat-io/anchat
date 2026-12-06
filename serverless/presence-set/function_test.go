//go:build !wasip1

// presence.set: the caller's own row, at the minute, nothing published — and
// nothing stored while the caller's Ghost Trail is on, decided by the statement
// that writes. The statement and the trigger that clears presence when Ghost
// Trail turns on are executed by tests/specs/presence-hidden-trigger-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSet_ownRowAtTheMinuteNothingPublished(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`}
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":1}]}`}
	out := oh.RunMain(t, main, `{"status":"ONLINE","user_id":"someone-else"}`)
	// No status echoed: under Ghost Trail what was stored is not what was asked.
	if out != `{"ok":true,"result":{}}` {
		t.Fatalf("written: %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE users")
	// MUTATION: the request's user id written — a caller sets another's presence;
	// the millisecond kept — a reader times the account to the second.
	if oh.ArgsOf(ops, "UPDATE users") != `[[ONLINE user-1]]` || !strings.Contains(ops[0].SQL, "%M:00.000Z") {
		t.Fatalf("the caller's own row at the minute: %v", ops)
	}
	// MUTATION: presence pushed to a topic — the DM relation it was gated by is gone.
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing published: %v", oh.Host.Publishes)
	}
	oh.ResetHost()
	if out := oh.RunMain(t, main, `{"status":"AWAY"}`); !strings.Contains(out, `"reason":"status"`) {
		t.Fatalf("ONLINE or OFFLINE: %s", out)
	}
}

// Every column written asks the caller's own Ghost Trail, in the statement: a
// read before it would act on a flag that may have turned on since.
func TestSet_underGhostTrailEveryColumnIsDecidedByTheStatement(t *testing.T) {
	ghost := oh.GhostTrailOnSQL("users.user_id")
	for _, col := range []string{"status", "last_seen", "status_updated_at"} {
		// MUTATION: the CASE dropped from last_seen (or another column) — a
		// per-minute activity stamp kept at rest for an account under Ghost Trail.
		if !strings.Contains(setStatusSQL, col+strings.Repeat(" ", 18-len(col))+"= CASE WHEN "+ghost+" THEN ") {
			t.Errorf("%s is written under the caller's flag: %s", col, setStatusSQL)
		}
	}
	if strings.Count(setStatusSQL, "?") != 2 {
		t.Fatalf("the status and the caller, no more: %s", setStatusSQL)
	}
}

func TestSet_vector(t *testing.T) {
	oh.CheckOpsVector(t, "presence-set-ops.json", []oh.OpsVectorEntry{{Name: "set status", Kind: "exec", SQL: setStatusSQL}})
}
