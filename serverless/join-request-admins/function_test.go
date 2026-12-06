//go:build !wasip1

// join-request.admins answers a join requester the group's CURRENT admins while
// its own request is pending, and nothing to anyone else. The statements are executed in
// tests/specs/join-request-admins-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const finished = `[{"user_id":"user-1","is_active":1}]`

func script(pending, admins string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, pending, admins}
}

func ask(t *testing.T, conversationID string) string {
	t.Helper()
	raw, _ := json.Marshal(map[string]interface{}{"conversation_id": conversationID})
	return oh.RunMain(t, main, string(raw))
}

func TestJoinRequestAdmins_aRequesterReadsTheCurrentAdminsOfItsOwnPendingRequest(t *testing.T) {
	script(`[{"c":1}]`, `[{"user_id":"admin-a"},{"user_id":"owner-z"}]`)

	out := ask(t, "g-1")

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"admin_user_ids":["admin-a","owner-z"]`) {
		t.Fatalf("the admins, ordered; got %s", out)
	}
	if oh.Wrote() {
		t.Fatal("a read writes nothing")
	}
	// The pending test asks about the CALLER's own row in THIS group.
	if q := oh.Host.Queries[1]; !strings.Contains(q.Args, `"g-1","user-1"`) {
		t.Fatalf("the caller's own row in the named group; got %s", q.Args)
	}
	// The admins are the group's, by the helper join-request.create answers with.
	if oh.Host.Queries[2].Query != oh.JoinRequestAdminsSQL {
		t.Fatalf("one definition of 'the group's admins'; got %s", oh.Host.Queries[2].Query)
	}
}

func TestJoinRequestAdmins_anyoneWhoHasNoPendingRequestOfItsOwnIsRefusedWithOneAnswer(t *testing.T) {
	// No pending request: not a requester, accepted, rejected, withdrawn, a DM, another
	// group, a group that does not exist — the same read finds no row, and says one thing.
	script(`[]`, `[{"user_id":"admin-a"}]`)
	known := ask(t, "g-1")
	script(`[]`, `[]`)
	unknown := ask(t, "g-does-not-exist")

	// MUTATION: the pending check dropped — any account lists any group's admins.
	for _, out := range []string{known, unknown} {
		if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"reason":"no_pending_request"`) ||
			strings.Contains(out, "admin-a") {
			t.Fatalf("no_pending_request and no names; got %s", out)
		}
	}
	// The same bytes: a probe cannot tell a group that exists from one that does not.
	if strings.ReplaceAll(known, "g-1", "g-x") != strings.ReplaceAll(unknown, "g-does-not-exist", "g-x") {
		t.Fatalf("one answer for a group that exists and one that does not:\n%s\n%s", known, unknown)
	}
}

func TestJoinRequestAdmins_anUnfinishedAccountReadsNothingAndAFailedReadIsNotNobody(t *testing.T) {
	script(`[{"c":1}]`, `[{"user_id":"admin-a"}]`)
	oh.Host.QueryResults[0] = `[{"user_id":"user-1","is_active":0}]`
	if out := ask(t, "g-1"); !strings.Contains(out, `"ACCOUNT_UNFINISHED"`) || strings.Contains(out, "admin-a") {
		t.Fatalf("unfinished: %s", out)
	}
	script(`[{"c":1}]`, `[{"user_id":"admin-a"}]`)
	oh.Host.QueryResults[1] = `{"error":"database is locked"}`
	if out := ask(t, "g-1"); strings.Contains(out, "no_pending_request") || strings.Contains(out, `"ok":true`) {
		t.Fatalf("a failed read is not 'no request'; got %s", out)
	}
	script(`[{"c":1}]`, `[{"user_id":"admin-a"}]`)
	oh.Host.QueryResults[2] = `{"error":"database is locked"}`
	if out := ask(t, "g-1"); strings.Contains(out, `"admin_user_ids"`) {
		t.Fatalf("a failed admins read is not an empty list; got %s", out)
	}
	script(`[]`, `[]`)
	if out := ask(t, ""); !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("conversation_id required: %s", out)
	}
}
