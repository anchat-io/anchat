//go:build !wasip1

// subscription-expiry-reminders reminds an account, once per threshold, that
// the subscription covering it the longest is about to end or has ended.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// nothingEnded answers the read of the accounts with a row that stopped
// granting (announceEnded): none.
const nothingEnded = `{"rows":[]}`

func TestReminders_neverRemindAnAdminGrant_butCountItAsCoverage(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns", "ntfy", "fcm") // three standing devices
	oh.Host.QueryResults = []string{`[]`, nothingEnded}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ok":true`) || len(oh.Host.Queries) == 0 {
		t.Fatalf("want an ok run that read the candidates, got %s", out)
	}
	q := oh.Host.Queries[0].Query
	outer, inner, found := strings.Cut(q, "NOT EXISTS")
	if !found {
		t.Fatalf("the candidates are the rows nothing outlasts: %s", q)
	}
	// MUTATION: the ADMIN filter dropped — a switch to FREE on the development
	// build is answered by "your VIP has expired, renew".
	if !strings.Contains(outer, "s.source <> 'ADMIN'") {
		t.Fatalf("an ADMIN grant is never reminded: %s", q)
	}
	// MUTATION: the filter moved into the coverage test — a paid row an ADMIN
	// grant outlasts is reminded to renew while the account is still covered.
	if strings.Contains(inner, "source") {
		t.Fatalf("every row counts as coverage, whatever its source: %s", q)
	}
}

func TestReminders_aDueSlotWakesTheUserWithTheTierAndNoText(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns", "ntfy", "fcm") // three standing devices
	oh.Host.QueryResults = []string{`[{"subscription_id":"s1","user_id":"u1","tier":"VIP","days_left":2.5}]`, nothingEnded}
	oh.Host.RowsAffected = 1 // the slot is won
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"sent":1`) {
		t.Fatalf("one reminder: %s", out)
	}
	// No "expires in 3 days", no tier name, no date: the device words it.
	if n := oh.AssertPushesContentFree(t, "expires", "renew", "Premium", "VIP ending"); n != 3 {
		t.Fatalf("one push to each of three devices; got %d", n)
	}
	d := oh.PushesTo(t, "apns")[0]["data"].(map[string]interface{})
	if d["type"] != "subscription" || d["event"] != "expiring" || d["tier"] != "VIP" || d["t"] != oh.TestTagOf("u1", "apns") {
		t.Fatalf("the event, the tier and the device's tag; got %v", d)
	}
	if _, has := d["recipientUserId"]; has {
		t.Fatalf("no account in a wake: %v", d)
	}
}

func TestReminders_anEndedSubscriptionIsItsOwnEvent(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns", "ntfy", "fcm") // three standing devices
	oh.Host.QueryResults = []string{`[{"subscription_id":"s1","user_id":"u1","tier":"VIP","days_left":-0.5}]`, nothingEnded}
	oh.Host.RowsAffected = 1
	oh.RunMain(t, main, `{}`)
	// MUTATION: "expired" sent as "expiring" — the device would have to infer the
	// end from a row.
	if d := oh.PushesTo(t, "ntfy")[0]["data"].(map[string]interface{}); d["event"] != "expired" {
		t.Fatalf("expired is its own event; got %v", d)
	}
}

func TestReminders_aSlotIsClaimedOnce(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns", "ntfy", "fcm") // three standing devices
	oh.Host.QueryResults = []string{`[{"subscription_id":"s1","user_id":"u1","tier":"VIP","days_left":0.5}]`, nothingEnded}
	oh.Host.RowsAffected = 0 // already sent
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"deduped":1`) || len(oh.Host.Pushes) != 0 {
		t.Fatalf("a slot already sent sends nothing: %s", out)
	}
}

func TestReminderSlot_picksTheMostRelevantThreshold(t *testing.T) {
	for days, want := range map[float64]string{-1: "expired", 0.5: "minus-1", 2: "minus-3", 6: "minus-7", 8: ""} {
		if got := reminderSlot(days); got != want {
			t.Fatalf("%v days left: slot %q, want %q", days, got, want)
		}
	}
}

// A row that stops granting has no writer, so the daily run announces
// it — once, in the commit that marks it.
func TestAnnounceEnded_theAccountsRelatedToAnOwnerAreToldInTheCommitThatMarksTheRow(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns", "ntfy", "fcm") // three standing devices
	oh.Host.QueryResults = []string{`{"rows":[{"user_id":"ann"},{"user_id":"bob"}]}`, oh.NothingOwed}
	oh.Host.TxResults = []string{oh.TxAuto}
	announced, more, err := announceEnded()
	if err != nil || announced != 2 || more {
		t.Fatalf("two accounts announced; got %d more=%v err=%v", announced, more, err)
	}
	// MUTATION: the mark outside the commit — a crash between the two announces
	// nothing, or announces every day.
	ops := oh.CommitWith(t, "UPDATE subscriptions SET end_announced_at", "INSERT INTO fanout_owed", "INSERT INTO events")
	if !oh.TierChangedOwed(ops, "ann") || !oh.TierChangedOwed(ops, "bob") {
		t.Fatalf("each account is announced; ops %v", ops)
	}
	// MUTATION: the lookup and the mark disagree on "ended" — a row announced
	// while it still grants, or never marked.
	read := oh.Host.Queries[0].Query
	mark := oh.SQLOf(ops, "UPDATE subscriptions SET end_announced_at")
	for _, want := range []string{"end_announced_at IS NULL", oh.SubscriptionEndedSQL} {
		if !strings.Contains(read, want) {
			t.Fatalf("the lookup holds %q: %s", want, read)
		}
	}
	if !strings.Contains(mark, "end_announced_at IS NULL") || !strings.Contains(mark, oh.SubscriptionEndedSQL) {
		t.Fatalf("the mark holds the same predicate: %s", mark)
	}
}

func TestAnnounceEnded_aLineEndsWhenItsAccessDoes(t *testing.T) {
	// The predicate is the negation of the one every tier read uses: access_until, which holds a crypto line's grace and a store
	// line's own end. Executed for every source in tier-changed-owed-sql.
	got := oh.SubscriptionEndedSQL
	for _, want := range []string{"access_until IS NOT NULL", "access_until <= datetime('now')"} {
		// MUTATION: expires_at read — a crypto line is announced as ended a week early.
		if !strings.Contains(got, want) {
			t.Fatalf("want %q in %s", want, got)
		}
	}
}

func TestReminders_aStoreLineThatRenewsItself_orWasRefunded_isNeverReminded(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns", "ntfy", "fcm") // three standing devices
	oh.Host.QueryResults = []string{`[]`, nothingEnded}
	oh.RunMain(t, main, `{}`)
	outer, _, _ := strings.Cut(oh.Host.Queries[0].Query, "NOT EXISTS (")
	// MUTATION: an auto-renewing App Store line told "renew" a week before the
	// store renews it; a refunded one told it expired.
	for _, want := range []string{"NOT (s.source IN ('APPLE', 'GOOGLE') AND s.auto_renew = 1)", "s.state <> 'REVOKED'"} {
		if !strings.Contains(outer, want) {
			t.Fatalf("the candidates hold %q: %s", want, outer)
		}
	}
}

func TestAnnounceEnded_aLongListIsCommittedInPartsUnderTheStatementLimit(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns", "ntfy", "fcm") // three standing devices
	var rows []string
	for i := 0; i < subjectsPerCommit+1; i++ {
		rows = append(rows, `{"user_id":"u`+strings.Repeat("x", i)+`"}`)
	}
	oh.Host.QueryResults = []string{`{"rows":[` + strings.Join(rows, ",") + `]}`, oh.NothingOwed, oh.NothingOwed}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	announced, _, err := announceEnded()
	if err != nil || announced != subjectsPerCommit+1 || len(oh.Host.TxOps) != 2 {
		t.Fatalf("two commits for %d accounts; got %d, %d commits, err %v", subjectsPerCommit+1, announced, len(oh.Host.TxOps), err)
	}
	for _, raw := range oh.Host.TxOps {
		// MUTATION: one commit for all — Orama refuses a transaction over 100 statements.
		if n := strings.Count(raw, `"kind"`); n > oh.MaxBatchOps {
			t.Fatalf("%d statements in a commit", n)
		}
	}
}

// A PREMIUM or VIP test tier (tier_overrides, migration 0311) that ends by time
// has no writer either: the same run announces it, once per end, in the commit
// that marks it, exactly as a line that stopped granting.
func TestAnnounceEnded_aTestTierThatEndedByTimeIsAnnouncedOnceInTheCommitThatMarksIt(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns", "ntfy", "fcm")
	oh.Host.QueryResults = []string{`{"rows":[{"user_id":"owner"}]}`, oh.NothingOwed}
	oh.Host.TxResults = []string{oh.TxAuto}
	announced, _, err := announceEnded()
	if err != nil || announced != 1 {
		t.Fatalf("the owner announced; got %d err=%v", announced, err)
	}
	// MUTATION: the test tiers left out of the lookup — an ended test tier is
	// drawn at its old badge by every related account.
	read := oh.Host.Queries[0].Query
	if !strings.Contains(read, "FROM tier_overrides") || !strings.Contains(read, oh.TierOverrideEndedUnannouncedSQL) {
		t.Fatalf("the lookup asks the ended test tiers: %s", read)
	}
	// MUTATION: the mark outside the commit, or a mark that is not the end it
	// announced — announced every day, or a later switch's end never announced.
	ops := oh.CommitWith(t, "UPDATE tier_overrides SET ended_announced_until = until", "INSERT INTO fanout_owed")
	if !oh.TierChangedOwed(ops, "owner") {
		t.Fatalf("the owner's tier change is owed; ops %v", ops)
	}
	mark := oh.SQLOf(ops, "UPDATE tier_overrides SET ended_announced_until = until")
	if !strings.Contains(mark, oh.TierOverrideEndedUnannouncedSQL) {
		t.Fatalf("the mark holds the lookup's predicate: %s", mark)
	}
}

// nftPrefs is a stored NFT grant whose chain read proved `code` `ageMs` ago.
func nftPrefs(code string, ageMs int64) string {
	return `{"nft_collection_type":"` + code + `","nft_verified_at":` + strconv.FormatInt(oh.FakeNowMs()-ageMs, 10) + `}`
}

// runWithCandidate runs the cron over one due VIP or PREMIUM line whose owner's
// preferences are `prefs`, the slot free to win, and answers the output.
func runWithCandidate(t *testing.T, tier, prefs string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.ScriptDevices("apns", "ntfy", "fcm") // three standing devices
	row, err := json.Marshal([]map[string]interface{}{{
		"subscription_id": "s1", "user_id": "u1", "tier": tier, "days_left": 0.5, "preferences": prefs,
	}})
	if err != nil {
		t.Fatal(err)
	}
	oh.Host.QueryResults = []string{string(row), nothingEnded}
	oh.Host.RowsAffected = 1 // the slot is won
	return oh.RunMain(t, main, `{}`)
}

// The account's tier is the highest of its lines and its NFT: a line that ends
// under an NFT of the same tier or higher ends nothing, and is not reminded.
func TestReminders_anNftAtTheLinesTierOrHigher_keepsTheAccountCovered(t *testing.T) {
	for _, c := range []struct{ name, tier, code string }{
		{"same tier", "PREMIUM", "700"},
		{"same tier VIP", "VIP", "100"},
		{"higher tier", "PREMIUM", "100"},
	} {
		out := runWithCandidate(t, c.tier, nftPrefs(c.code, 60_000))
		// MUTATION: the NFT not read — "Premium ending soon" to an NFT holder
		// who stays Premium.
		if !strings.Contains(out, `"sent":0`) || !strings.Contains(out, `"nft_covered":1`) || len(oh.Host.Pushes) != 0 {
			t.Fatalf("%s: no reminder; got %s, %d pushes", c.name, out, len(oh.Host.Pushes))
		}
		// MUTATION: the slot claimed before the check — a covered line burns
		// its slot.
		for _, e := range oh.Host.Executes {
			if strings.Contains(e.Query, "subscription_reminder_log") {
				t.Fatalf("%s: no slot claimed; got %s", c.name, e.Query)
			}
		}
	}
}

func TestReminders_anNftBelowTheLinesTier_stillReminds(t *testing.T) {
	// An NFT Premium account whose VIP line ends loses VIP.
	out := runWithCandidate(t, "VIP", nftPrefs("700", 60_000))
	// MUTATION: any NFT read as coverage — the VIP is lost without a word.
	if !strings.Contains(out, `"sent":1`) || len(oh.PushesTo(t, "apns")) != 1 {
		t.Fatalf("the VIP reminder is sent: %s", out)
	}
}

func TestReminders_anNftWhoseProofRanOut_stillReminds(t *testing.T) {
	out := runWithCandidate(t, "PREMIUM", nftPrefs("100", oh.NftVerifiedForMs))
	// MUTATION: the stored code read without its proof time — a sold NFT keeps
	// silencing the reminder of a tier it no longer grants.
	if !strings.Contains(out, `"sent":1`) || len(oh.PushesTo(t, "apns")) != 1 {
		t.Fatalf("a grant past its proof covers nothing: %s", out)
	}
}

func TestReminders_noNft_reminds(t *testing.T) {
	for _, prefs := range []string{"", `{"theme":"dark"}`} {
		out := runWithCandidate(t, "PREMIUM", prefs)
		if !strings.Contains(out, `"sent":1`) || len(oh.PushesTo(t, "apns")) != 1 {
			t.Fatalf("prefs %q: the reminder is sent: %s", prefs, out)
		}
	}
}

// The preferences are read with the candidates, in the same statement: one read
// for the batch, never one per row.
func TestReminders_thePreferencesComeWithTheCandidates(t *testing.T) {
	runWithCandidate(t, "PREMIUM", "")
	q := oh.Host.Queries[0].Query
	if !strings.Contains(q, "LEFT JOIN users u ON u.user_id = s.user_id") || !strings.Contains(q, "AS preferences") {
		t.Fatalf("the candidates carry the owner's preferences: %s", q)
	}
	for _, later := range oh.Host.Queries[1:] {
		if strings.Contains(later.Query, "preferences") {
			t.Fatalf("no read of the preferences per row: %s", later.Query)
		}
	}
}
