//go:build !wasip1

// account-suspend-admin: the operator suspends an account and lifts it — one operator write each, on the account's own topic, with a
// notice from AnChat, the action logged with its note, and nothing deleted.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const actionID = "3d2e1f0a-4b5c-4d6e-8f70-819203a4b5c6"

const clock = int64(1764000000000)

func admin(reads ...string) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.SetTestPepper()
	oh.Host.QueryResults = reads
	oh.Host.TxResults = []string{oh.TxAuto}
}

func rows(r string) string { return `{"rows":` + r + `}` }

const accountRow = `[{"user_id":"user-7"}]`

func TestSuspend_isOneWriteOnTheAccountsTopic_withItsNoticeItsLogAndItsEvent(t *testing.T) {
	admin(rows(accountRow), oh.NoRecord, oh.NothingOwed)
	out := oh.RunMain(t, main, `{"action":"suspend","action_id":"`+actionID+`","username":"Spammer_1","reason":"spam","days":7,"note":"three reports"}`)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"user_id":"user-7"`) {
		t.Fatalf("suspended; got %s", out)
	}
	// MUTATION: the username read in the clear — the tag, never the name.
	if q := oh.Host.Queries[0]; !strings.Contains(q.Query, "username_tag = ?") || strings.Contains(q.Args, "spammer") {
		t.Fatalf("found by its tag: %+v", q)
	}
	ops := oh.CommitWith(t, "INSERT INTO account_suspensions", "INSERT INTO account_suspension_actions",
		"INSERT INTO system_notices", "INSERT INTO events", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.OperatorRecordKey("account.suspend", actionID)) {
		t.Fatalf("the operator's record: %s", got)
	}
	// MUTATION: the guard dropped — an account suspended twice, or a vanished one.
	if rec := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(rec, oh.SuspensionHoldsSQL) || !strings.Contains(rec, "deleted_at IS NULL") {
		t.Fatalf("guarded: %s", rec)
	}
	// The row keeps the event's seq; nothing is deleted.
	if sql := oh.SQLOf(ops, "INSERT INTO account_suspensions"); !strings.Contains(sql, oh.SeqRefSQL()) {
		t.Fatalf("the seq is the topic's: %s", sql)
	}
	for _, op := range ops {
		if strings.HasPrefix(strings.TrimSpace(op.SQL), "DELETE") && !strings.Contains(op.SQL, "system_notice_recipients") && !strings.Contains(op.SQL, "commit_marks") {
			t.Fatalf("a suspension deletes nothing: %s", op.SQL)
		}
	}
	notice := oh.ArgsOf(ops, "INSERT INTO system_notices")
	for _, frag := range []string{actionID, "Your account is suspended", "for sending spam", "abuse@anchat.io", "public groups"} {
		if !strings.Contains(notice, frag) {
			t.Fatalf("the notice holds %q: %s", frag, notice)
		}
	}
	if strings.Contains(notice, "three reports") {
		t.Fatal("the operator's note is never shown")
	}
	events := oh.ArgsOf(ops, "INSERT INTO events")
	if !strings.Contains(events, "user/user-7/account") || !strings.Contains(events, "account.suspended") ||
		!strings.Contains(events, `"reason":"spam"`) || !strings.Contains(events, `"until":`) {
		t.Fatalf("account.suspended on its topic: %s", events)
	}
}

func TestSuspend_badRequestsAreRefusedBeforeAnything(t *testing.T) {
	for name, body := range map[string]string{
		"a reason not a kind": `{"action":"suspend","action_id":"` + actionID + `","user_id":"u","reason":"rude","note":"n"}`,
		"no note":             `{"action":"suspend","action_id":"` + actionID + `","user_id":"u","reason":"spam","note":" "}`,
		"too many days":       `{"action":"suspend","action_id":"` + actionID + `","user_id":"u","reason":"spam","days":400,"note":"n"}`,
		"both names":          `{"action":"suspend","action_id":"` + actionID + `","user_id":"u","username":"x","reason":"spam","note":"n"}`,
		"no id":               `{"action":"suspend","action_id":"x","user_id":"u","reason":"spam","note":"n"}`,
	} {
		admin()
		if out := oh.RunMain(t, main, body); !strings.Contains(out, "VALIDATION_FAILED") || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused; got %s", name, out)
		}
	}
}

func TestLift_withdrawsTheSuspensionsNoticeAndSaysReinstated(t *testing.T) {
	susp := `[{"reason":"spam","until":null,"suspended_at":1,"lifted_at":null,"report_id":null,"notice_id":"9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d","holds":1}]`
	admin(rows(accountRow), oh.NoRecord, rows(susp), oh.NothingOwed)
	out := oh.RunMain(t, main, `{"action":"lift","action_id":"`+actionID+`","user_id":"user-7","note":"appeal upheld"}`)
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("lifted; got %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE account_suspensions SET lifted_at", "UPDATE system_notices SET withdrawn_at",
		"INSERT INTO system_notices", "INSERT INTO account_suspension_actions", "INSERT INTO events")
	if !strings.Contains(oh.ArgsOf(ops, "UPDATE system_notices SET withdrawn_at"), "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d") {
		t.Fatal("the suspension's notice is withdrawn")
	}
	if events := oh.ArgsOf(ops, "INSERT INTO events"); !strings.Contains(events, "account.reinstated") {
		t.Fatalf("account.reinstated: %s", events)
	}
}

func TestLift_noSuspensionIsRefusedByName(t *testing.T) {
	admin(rows(accountRow), oh.NoRecord, rows(`[]`))
	if out := oh.RunMain(t, main, `{"action":"lift","action_id":"`+actionID+`","user_id":"user-7","note":"n"}`); !strings.Contains(out, "not_suspended") {
		t.Fatalf("refused by name; got %s", out)
	}
}

func TestFindAndList_readThePredicateWriteNothing(t *testing.T) {
	admin(rows(accountRow), rows(`[]`))
	out := oh.RunMain(t, main, `{"action":"find","user_id":"user-7"}`)
	if !strings.Contains(out, `"suspension":null`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("found, none held; got %s", out)
	}
	admin(rows(`[]`))
	oh.RunMain(t, main, `{"action":"list"}`)
	if !strings.Contains(oh.Host.Queries[0].Query, oh.SuspensionHoldsSQL) {
		t.Fatal("list reads the one predicate")
	}
}
