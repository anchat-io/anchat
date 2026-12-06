//go:build !wasip1

// subscription-tier-switch sets the caller's own TEST TIER on the development
// namespace: the account's `tier_overrides` row (FREE until cleared, PREMIUM or
// VIP for the days asked, or none: CLEAR), and ONE `subscription.test_tier`
// event carrying the row — one client write keyed on
// the outbox nonce. No entitlement line is written, ended or stacked on.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const finished = `[{"user_id":"carol","is_active":1}]`
const ends = `[{"e":"2026-11-10 10:00:00"}]`

// switching is carol's switch: the caller, the reads in order, the commit's answer.
func switching(tx string, queries ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = append([]string{finished}, queries...)
	if tx != "" {
		oh.Host.TxResults = []string{tx}
	}
}

// noLineTouched: the commit writes no entitlement line of any source.
func noLineTouched(t *testing.T, ops []oh.TxOp) {
	t.Helper()
	for _, op := range ops {
		// MUTATION: the old switch back — an ADMIN line written, or the account's
		// lines ended: a store line would still win the max, and a paid line
		// would be lost to a test.
		if strings.Contains(op.SQL, "subscriptions") {
			t.Fatalf("a test tier touches no entitlement line: %s", op.SQL)
		}
	}
}

func TestSwitch_toATier_setsTheTestTier_forTheDaysAsked_inOneWrite(t *testing.T) {
	switching(oh.TxAuto, oh.NoRecord, ends)
	out := oh.RunMain(t, main, `{"tier":"VIP","days":7,"nonce":"n1"}`)
	for _, want := range []string{`"ok":true`, `"tier":"VIP"`, `"until":"2026-11-10 10:00:00"`, `"server_seq":9`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	// MUTATION: the row, the event or the record outside the commit — a tier the
	// account's devices never hear of, or one set twice.
	ops := oh.CommitWith(t, "INSERT INTO tier_overrides", "INSERT INTO events", "INSERT INTO idempotency_log")
	noLineTouched(t, ops)
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("subscription.tier-switch", "carol", "n1")) {
		t.Fatalf("one record per outbox row, keyed on its nonce: %s", got)
	}
	set := oh.SQLOf(ops, "INSERT INTO tier_overrides")
	// MUTATION: a plain INSERT — the second switch of an account fails on its key;
	// or a conflict that keeps the old tier or end.
	for _, want := range []string{"ON CONFLICT(user_id) DO UPDATE SET", "tier = excluded.tier", "until = excluded.until", "server_seq = excluded.server_seq"} {
		if !strings.Contains(set, want) {
			t.Fatalf("the switch replaces the account's test tier whole (%s): %s", want, set)
		}
	}
	// MUTATION: the row's seq not the event's — a device orders it by nothing.
	if !strings.Contains(set, oh.SeqRefSQL()) {
		t.Fatalf("the row carries the event's seq: %s", set)
	}
	// MUTATION: the end in the ISO form, or another account's row.
	if got := oh.ArgsOf(ops, "INSERT INTO tier_overrides"); !strings.HasPrefix(got, "[[carol VIP 2026-11-10 10:00:00 ") ||
		!strings.HasSuffix(got, " user/carol/account]]") {
		t.Fatalf("carol's VIP until the database's end: %s", got)
	}
	ev := oh.SQLOf(ops, "INSERT INTO events")
	if !strings.Contains(ev, "FROM tier_overrides o WHERE o.user_id = ?") || !strings.Contains(ev, "'until', o.until") {
		t.Fatalf("the event carries the row as the commit wrote it: %s", ev)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO events"); !strings.Contains(got, "subscription.test_tier") {
		t.Fatalf("the event is subscription.test_tier: %s", got)
	}
	if !oh.HomeWakeOwed(ops, "user/carol/account") {
		t.Fatalf("the account's devices are owed the wake; ops %v", ops)
	}
	// MUTATION: no announcement — the chats list of every contact keeps drawing
	// the old badge for as long as the app runs.
	if !oh.TierChangedOwed(ops, "carol") {
		t.Fatalf("the accounts related to carol are owed user.tier_changed, naming her and no tier; ops %v", ops)
	}
}

func TestSwitch_toFree_isATestTierUntilCleared(t *testing.T) {
	// No end is computed: FREE holds until the owner clears it.
	switching(oh.TxAuto, oh.NoRecord)
	out := oh.RunMain(t, main, `{"tier":"FREE","nonce":"n2"}`)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"until":null`) {
		t.Fatalf("want FREE answered with no end, got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO tier_overrides", "INSERT INTO events")
	noLineTouched(t, ops)
	// MUTATION: FREE written as "no test tier" — the store's VIP line decides again.
	if got := oh.ArgsOf(ops, "INSERT INTO tier_overrides"); !strings.HasPrefix(got, "[[carol FREE <nil> ") {
		t.Fatalf("FREE is a test tier with no end: %s", got)
	}
}

func TestSwitch_clear_endsTheTestTier(t *testing.T) {
	switching(oh.TxAuto, oh.NoRecord)
	out := oh.RunMain(t, main, `{"tier":"CLEAR","nonce":"n3"}`)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"tier":"CLEAR"`) {
		t.Fatalf("want CLEAR answered, got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO tier_overrides", "INSERT INTO events")
	noLineTouched(t, ops)
	// MUTATION: CLEAR written as a tier, or as FREE — the lines never decide again.
	if got := oh.ArgsOf(ops, "INSERT INTO tier_overrides"); !strings.HasPrefix(got, "[[carol <nil> <nil> ") {
		t.Fatalf("CLEAR keeps the row with no tier and no end: %s", got)
	}
	if !oh.TierChangedOwed(ops, "carol") {
		t.Fatalf("a clear moves the tier too: user.tier_changed is owed; ops %v", ops)
	}
}

func TestSwitch_aRequestOutOfBounds_isRefused_andNothingWritten(t *testing.T) {
	for _, body := range []string{
		`{"tier":"GOLD","days":7,"nonce":"n"}`,
		`{"tier":"PREMIUM","nonce":"n"}`,
		`{"tier":"PREMIUM","days":0,"nonce":"n"}`,
		`{"tier":"VIP","days":31,"nonce":"n"}`,
		`{"tier":"VIP","days":-1,"nonce":"n"}`,
		`{"tier":"FREE","days":3,"nonce":"n"}`,
		`{"tier":"CLEAR","days":3,"nonce":"n"}`,
		`{"tier":"NONE","nonce":"n"}`,
	} {
		switching("", oh.NoRecord, ends)
		out := oh.RunMain(t, main, body)
		// MUTATION: no bound on days — a "test" tier for years.
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: want VALIDATION_FAILED and nothing written, got %s", body, out)
		}
	}
}

func TestSwitch_aSecondSendIsAnsweredTheFirstsAnswer_andWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, struct {
			Tier string `json:"tier"`
			Days int    `json:"days"`
		}{"VIP", 7}, true, 6, `{"result":{"tier":"VIP","until":"2026-11-10 10:00:00","server_seq":6}}`),
		oh.NothingOwed}
	out := oh.RunMain(t, main, `{"tier":"VIP","days":7,"nonce":"n1"}`)
	// MUTATION: no record — a retry sets the test tier again, with a later end.
	if !strings.Contains(out, `"deduped":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want the first answer, deduped, nothing written; got %s", out)
	}
}

func TestSwitch_anUnfinishedAccount_isRefused(t *testing.T) {
	switching("", oh.NoRecord, ends)
	oh.Host.QueryResults[0] = `[{"user_id":"carol","is_active":0}]`
	out := oh.RunMain(t, main, `{"tier":"VIP","days":7,"nonce":"n1"}`)
	if !strings.Contains(out, `"ACCOUNT_UNFINISHED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want ACCOUNT_UNFINISHED and nothing written, got %s", out)
	}
}
