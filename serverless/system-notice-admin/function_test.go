//go:build !wasip1

// system-notice-admin publishes, counts, lists and withdraws AnChat's own
// notices. The audience is chosen here; each chosen account gets a
// copy on its own account topic.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

const clock = int64(1763900000000)

const id = "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c"

const day = int64(24 * 60 * 60 * 1000)

func admin() {
	oh.ResetHost()
	oh.Host.ClockMs = clock
}

func publishBody(audience, over string) string {
	return `{"action":"publish","notice_id":"` + id + `","title":"Scheduled maintenance","body":"AnChat may be slow tonight.",` +
		`"expires_at":` + itoa(clock+7*day) + `,"audience":` + audience + over + `}`
}

func itoa(n int64) string {
	b := []byte{}
	if n == 0 {
		return "0"
	}
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

const heldNotice = `{"rows":[{"notice_id":"` + id + `","title":"Scheduled maintenance","body":"AnChat may be slow tonight.","action":null,"audience":"tier:FREE","recipient_count":2,"created_at":1763900000000,"expires_at":1764504800000,"withdrawn_at":null}]}`

const noOwed = `{"rows":[]}`

// notHeld: the publish's first read, no notice under its id.
const notHeld = `{"rows":[]}`

func TestPublish_toATier_choosesOnTheServer_andCopiesToEachChosenAccountsOwnTopic(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{
		notHeld,
		`{"rows":[{"user_id":"u-free-1"},{"user_id":"u-premium"},{"user_id":"u-free-2"}]}`,
		`{"rows":[{"user_id":"u-free-1","preferences":"","sub_tier":"","override_tier":""},` +
			`{"user_id":"u-premium","preferences":"","sub_tier":"PREMIUM","override_tier":""},` +
			`{"user_id":"u-free-2","preferences":"","sub_tier":"","override_tier":""}]}`,
		noOwed,
		heldNotice,
	}
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, publishBody(`{"kind":"tier","tier":"FREE"}`, ``))
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"recipient_count":2`) {
		t.Fatalf("published, with its delivery count: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO system_notices", "INSERT INTO system_notice_recipients", "INSERT INTO events")
	// MUTATION: the tier filter dropped — a FREE notice reaches a Premium account.
	if got := oh.ArgsOf(ops, "INSERT INTO system_notice_recipients"); !strings.Contains(got, `["u-free-1","u-free-2"]`) {
		t.Fatalf("exactly the FREE accounts are chosen: %s", got)
	}
	if strings.Contains(oh.ArgsOf(ops, "INSERT INTO system_notice_recipients"), "u-premium") {
		t.Fatal("a Premium account is not in a FREE notice's audience")
	}
	// MUTATION: a broadcast topic — every copy is on the chosen account's own topic.
	owed := oh.SQLOf(ops, "INSERT INTO fanout_owed")
	if !strings.Contains(owed, `'user/' || r.user_id || '/account'`) {
		t.Fatalf("each copy goes to its account's own topic: %s", owed)
	}
	if strings.Contains(owed, "audience") {
		t.Fatalf("a device is never told why it was chosen: %s", owed)
	}
	// The label is kept for the admin's list.
	if got := oh.ArgsOf(ops, "INSERT INTO system_notices"); !strings.Contains(got, "tier:FREE") {
		t.Fatalf("the audience label is kept: %s", got)
	}
}

func TestPublish_toAUsername_findsTheAccountByItsTag_andNeverKeepsTheName(t *testing.T) {
	admin()
	oh.SetTestPepper()
	tag, err := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormUsername, "alice")
	if err != nil {
		t.Fatal(err)
	}
	oh.Host.QueryResults = []string{notHeld, `{"rows":[{"user_id":"u-alice"}]}`, noOwed, heldNotice}
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, publishBody(`{"kind":"user","username":"Alice"}`, ``))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("published: %s", out)
	}
	if len(oh.Host.Queries) < 2 || !strings.Contains(oh.Host.Queries[1].Query, "username_tag = ?") {
		t.Fatalf("the account is found by its directory tag: %v", oh.Host.Queries)
	}
	// MUTATION: the name normalised differently, or looked up in clear.
	if got := oh.Host.Queries[1].Args; got != `["`+tag+`"]` {
		t.Fatalf("the lookup binds the tag of the normalised name: %s", got)
	}
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(strings.ToLower(tx), "alice\"") || strings.Contains(tx, "Alice") {
			t.Fatalf("the username is never written: %s", tx)
		}
	}
	ops := oh.CommitWith(t, "INSERT INTO system_notices")
	if got := oh.ArgsOf(ops, "INSERT INTO system_notices"); !strings.Contains(got, " user ") {
		t.Fatalf("a notice to one account is labelled 'user', never by name: %s", got)
	}
}

func TestPublish_toNobody_isRefusedByName_andWritesNothing(t *testing.T) {
	admin()
	oh.SetTestPepper()
	oh.Host.QueryResults = []string{notHeld, `{"rows":[]}`}
	out := oh.RunMain(t, main, publishBody(`{"kind":"user","username":"nobody"}`, ``))
	// MUTATION: published to an empty list — the admin is told it went out.
	if !strings.Contains(out, `"NOT_FOUND"`) || !strings.Contains(out, "no_recipients") {
		t.Fatalf("want NOT_FOUND no_recipients, got %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing written: %v", oh.Host.TxOps)
	}
}

func TestPublish_anIDHeldAlready_isRefusedByName_andNeverOverwritten(t *testing.T) {
	admin()
	// Another notice under the id, committed between the read and the commit.
	other := strings.Replace(heldNotice, "Scheduled maintenance", "Another notice", 1)
	oh.Host.QueryResults = []string{notHeld, `{"rows":[{"user_id":"u-1"}]}`, other}
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":0,"results":[{"kind":"exec","error":"UNIQUE constraint failed","code":"CONSTRAINT_VIOLATION"}]}`}
	out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, ``))
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "notice_exists") {
		t.Fatalf("want CONFLICT notice_exists, got %s", out)
	}
	// MUTATION: INSERT OR REPLACE — a second publish rewrites a notice devices hold.
	insert := oh.SQLOf(oh.CommitWith(t, "INSERT INTO system_notices"), "INSERT INTO system_notices")
	if !strings.HasPrefix(strings.TrimSpace(insert), "INSERT INTO system_notices") || strings.Contains(insert, "ON CONFLICT") {
		t.Fatalf("a plain insert, first in the commit: %s", insert)
	}
}

func TestPublish_isValidated_andWritesNothingWhenWrong(t *testing.T) {
	for name, body := range map[string]string{
		"an id in capitals":       strings.Replace(publishBody(`{"kind":"everyone"}`, ``), id, strings.ToUpper(id), 1),
		"no title":                strings.Replace(publishBody(`{"kind":"everyone"}`, ``), "Scheduled maintenance", " ", 1),
		"a long title":            strings.Replace(publishBody(`{"kind":"everyone"}`, ``), "Scheduled maintenance", strings.Repeat("x", 81), 1),
		"a long body":             strings.Replace(publishBody(`{"kind":"everyone"}`, ``), "AnChat may be slow tonight.", strings.Repeat("y", 601), 1),
		"a control character":     strings.Replace(publishBody(`{"kind":"everyone"}`, ``), "Scheduled maintenance", `Sched\u0007`, 1),
		"a link out of the app":   publishBody(`{"kind":"everyone"}`, `,"target":"https://example.com"`),
		"an unknown place":        publishBody(`{"kind":"everyone"}`, `,"target":"settings:delete-account"`),
		"an expiry that passed":   strings.Replace(publishBody(`{"kind":"everyone"}`, ``), itoa(clock+7*day), itoa(clock), 1),
		"a life past 90 days":     strings.Replace(publishBody(`{"kind":"everyone"}`, ``), itoa(clock+7*day), itoa(clock+91*day), 1),
		"no audience":             publishBody(`null`, ``),
		"an unknown audience":     publishBody(`{"kind":"friends"}`, ``),
		"a tier of GOLD":          publishBody(`{"kind":"tier","tier":"GOLD"}`, ``),
		"a tier with a username":  publishBody(`{"kind":"tier","tier":"VIP","username":"bob"}`, ``),
		"everyone with a tier":    publishBody(`{"kind":"everyone","tier":"VIP"}`, ``),
		"a username outside rule": publishBody(`{"kind":"user","username":"9bob"}`, ``),
	} {
		t.Run(name, func(t *testing.T) {
			admin()
			oh.SetTestPepper()
			oh.Host.QueryResults = []string{notHeld, `{"rows":[{"user_id":"u-1"}]}`}
			out := oh.RunMain(t, main, body)
			if !strings.Contains(out, `"VALIDATION_FAILED"`) {
				t.Fatalf("want VALIDATION_FAILED, got %s", out)
			}
			if len(oh.Host.TxOps) != 0 {
				t.Fatalf("nothing written: %v", oh.Host.TxOps)
			}
		})
	}
}

func TestPublish_theButtonMayOpenOnlyAPlaceInTheApp(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{notHeld, `{"rows":[{"user_id":"u-1"}]}`, noOwed, heldNotice}
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, `,"target":"plans:VIP"`))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a place in the app is taken: %s", out)
	}
	if got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO system_notices"), "INSERT INTO system_notices"); !strings.Contains(got, "plans:VIP") {
		t.Fatalf("the action is kept: %s", got)
	}
}

// A public group by its slug, with the button's words (the group action):
// kept as it came, the same TEXT column as a plans action.
func TestPublish_theButtonMayOpenAPublicGroup(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{notHeld, `{"rows":[{"user_id":"u-1"}]}`, noOwed, heldNotice}
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, `,"target":"group:support Join AnChat Support"`))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a public group is a place in the app: %s", out)
	}
	if got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO system_notices"), "INSERT INTO system_notices"); !strings.Contains(got, "group:support Join AnChat Support") {
		t.Fatalf("the action is kept whole: %s", got)
	}
}

func TestPublish_aGroupActionOutOfShape_isRefusedBeforeAnyRead(t *testing.T) {
	for _, target := range []string{"group:https://x y", "group:Support Join", "group:support  Join", "group:support"} {
		admin()
		body, _ := json.Marshal(target)
		out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, `,"target":`+string(body)))
		// MUTATION: the server takes what the script would refuse — it is the authority.
		if !strings.Contains(out, "VALIDATION_FAILED") {
			t.Errorf("%q: %s", target, out)
		}
		if len(oh.Host.TxOps) != 0 || len(oh.Host.Queries) != 0 {
			t.Errorf("%q: read or written", target)
		}
	}
}

// A new build by its number (the update action): kept as it came, the same
// TEXT column as the other actions.
func TestPublish_theButtonMayAnnounceABuild(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{notHeld, `{"rows":[{"user_id":"u-1"}]}`, noOwed, heldNotice}
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, `,"target":"update:115"`))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a build is taken: %s", out)
	}
	if got := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO system_notices"), "INSERT INTO system_notices"); !strings.Contains(got, "update:115") {
		t.Fatalf("the action is kept: %s", got)
	}
}

func TestPublish_anUpdateActionOutOfShape_isRefusedBeforeAnyRead(t *testing.T) {
	for _, target := range []string{"update:", "update:0", "update:0115", "update:-1", "update:+1",
		"update:1.5", "update:115 Update", "update: 115", "update:1234567890", "update:https://x"} {
		admin()
		body, _ := json.Marshal(target)
		out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, `,"target":`+string(body)))
		// MUTATION: the build's check dropped — a button the device cannot read.
		if !strings.Contains(out, "VALIDATION_FAILED") {
			t.Errorf("%q: %s", target, out)
		}
		if len(oh.Host.TxOps) != 0 || len(oh.Host.Queries) != 0 {
			t.Errorf("%q: read or written", target)
		}
	}
}

func TestCount_writesNothing(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{`{"rows":[{"user_id":"u-1"},{"user_id":"u-2"}]}`}
	out := oh.RunMain(t, main, `{"action":"count","audience":{"kind":"trial"}}`)
	if !strings.Contains(out, `"recipients":2`) {
		t.Fatalf("the audience's size: %s", out)
	}
	// MUTATION: a trial read that takes any line, not one that grants now.
	if !strings.Contains(oh.Host.Queries[0].Query, "s.source = 'TRIAL'") || !strings.Contains(oh.Host.Queries[0].Query, oh.SubscriptionGrantsSQL) {
		t.Fatalf("the trial audience is the accounts whose trial grants now: %s", oh.Host.Queries[0].Query)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("count writes nothing: %v", oh.Host.TxOps)
	}
}

func TestAudience_isOnlyLiveFinishedAccounts(t *testing.T) {
	for _, sql := range []string{liveAccountsSQL, byUsernameSQL, inTrialSQL} {
		// MUTATION: an unfinished or deleted account is chosen.
		if !strings.Contains(sql, "is_active = 1") || !strings.Contains(sql, "deleted_at IS NULL") {
			t.Fatalf("only finished, live accounts: %s", sql)
		}
	}
}

func TestWithdraw_sendsOnlyTheWithdrawalThisCallMade(t *testing.T) {
	admin()
	withdrawn := strings.Replace(heldNotice, `"withdrawn_at":null`, `"withdrawn_at":1763900000000`, 1)
	oh.Host.QueryResults = []string{heldNotice, noOwed, withdrawn}
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, `{"action":"withdraw","notice_id":"`+id+`"}`)
	if !strings.Contains(out, `"withdrawn_now":true`) {
		t.Fatalf("withdrawn by this call: %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE system_notices SET withdrawn_at", "INSERT INTO fanout_owed")
	// MUTATION: the guard dropped — a second withdrawal moves the moment.
	if !strings.Contains(oh.SQLOf(ops, "UPDATE system_notices"), "withdrawn_at IS NULL") {
		t.Fatal("a withdrawal is set once")
	}
	// MUTATION: copies of every notice withdrawn at any time.
	owed := oh.SQLOf(ops, "INSERT INTO fanout_owed")
	if !strings.Contains(owed, "n.withdrawn_at = ?") || !strings.Contains(oh.ArgsOf(ops, "INSERT INTO fanout_owed"), fmt.Sprint(float64(clock))) {
		t.Fatalf("the copies select the withdrawal made at this moment: %s", owed)
	}
}

func TestWithdraw_twice_writesNothing(t *testing.T) {
	admin()
	withdrawn := strings.Replace(heldNotice, `"withdrawn_at":null`, `"withdrawn_at":1763800000000`, 1)
	oh.Host.QueryResults = []string{withdrawn}
	out := oh.RunMain(t, main, `{"action":"withdraw","notice_id":"`+id+`"}`)
	if !strings.Contains(out, `"withdrawn_now":false`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("withdrawn before, nothing written: %s %v", out, oh.Host.TxOps)
	}
}

func TestWithdraw_anUnknownNotice_isNotFound(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	out := oh.RunMain(t, main, `{"action":"withdraw","notice_id":"`+id+`"}`)
	if !strings.Contains(out, `"NOT_FOUND"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want NOT_FOUND and nothing written: %s", out)
	}
}

func TestList_answersTheNoticesWithTheirCounts(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{heldNotice}
	out := oh.RunMain(t, main, `{"action":"list"}`)
	if !strings.Contains(out, `"recipient_count":2`) || !strings.Contains(out, `"audience":"tier:FREE"`) || !strings.Contains(out, `"now":`) {
		t.Fatalf("the list: %s", out)
	}
}

func TestAnUnknownAction_isRefused(t *testing.T) {
	admin()
	out := oh.RunMain(t, main, `{"action":"send"}`)
	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("want VALIDATION_FAILED, got %s", out)
	}
}

// A retry after a lost answer (the script's --id): the held notice is the same,
// so it is the answer — nothing chosen, nothing written, its wakes drained again.
func TestPublish_aRetryOfAHeldNotice_answersItAndWritesNothing(t *testing.T) {
	admin()
	held := strings.Replace(heldNotice, `"audience":"tier:FREE"`, `"audience":"everyone"`, 1)
	oh.Host.QueryResults = []string{held, noOwed}
	out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, ``))
	// MUTATION: the held read dropped — the retry is CONFLICT, or a second publish.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"published_now":false`) || !strings.Contains(out, `"recipient_count":2`) {
		t.Fatalf("the held notice answers the retry: %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing written by a retry: %v", oh.Host.TxOps)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM users") {
			t.Fatalf("a retry chooses nobody: %s", q.Query)
		}
	}
	// The drain of what it owes is asked again.
	if !strings.Contains(oh.Host.Queries[len(oh.Host.Queries)-1].Query, "fanout_owed") {
		t.Fatalf("the retry drains the notice's owed wakes: %v", oh.Host.Queries)
	}
}

// Another notice under a held id is refused, never overwritten or answered as it.
func TestPublish_anotherNoticeUnderAHeldID_isConflict(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{heldNotice}
	out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, ``))
	if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "notice_exists") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want CONFLICT notice_exists and nothing written: %s", out)
	}
}

// The button is part of the notice: the same id with another build, or with
// a build where the held one had none, is another notice.
func TestPublish_anotherBuildUnderAHeldID_isConflict(t *testing.T) {
	everyone := strings.Replace(heldNotice, `"audience":"tier:FREE"`, `"audience":"everyone"`, 1)
	held115 := strings.Replace(everyone, `"action":null`, `"action":"update:115"`, 1)
	for name, c := range map[string]struct{ held, target string }{
		"another build":          {held115, `,"target":"update:116"`},
		"a build, none held":     {everyone, `,"target":"update:115"`},
		"no build, a build held": {held115, ``},
		"a plan, a build held":   {held115, `,"target":"plans:VIP"`},
	} {
		t.Run(name, func(t *testing.T) {
			admin()
			oh.Host.QueryResults = []string{c.held}
			out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, c.target))
			// MUTATION: the action left out of sameNotice — answered as the held one.
			if !strings.Contains(out, `"CONFLICT"`) || !strings.Contains(out, "notice_exists") || len(oh.Host.TxOps) != 0 {
				t.Fatalf("want CONFLICT notice_exists and nothing written: %s", out)
			}
		})
	}
	// The same build is the retry's answer.
	admin()
	oh.Host.QueryResults = []string{held115, noOwed}
	out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, `,"target":"update:115"`))
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"published_now":false`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("the same build answers the retry: %s", out)
	}
}

// A publish is one bounded commit: an audience past maxRecipients is refused by
// name before anything is written.
func TestPublish_anAudiencePastTheBound_isRefusedByName(t *testing.T) {
	admin()
	rows := make([]string, 0, maxRecipients+1)
	for i := 0; i <= maxRecipients; i++ {
		rows = append(rows, fmt.Sprintf(`{"user_id":"u-%05d"}`, i))
	}
	oh.Host.QueryResults = []string{notHeld, `{"rows":[` + strings.Join(rows, ",") + `]}`}
	out := oh.RunMain(t, main, publishBody(`{"kind":"everyone"}`, ``))
	// MUTATION: the bound dropped — one unbounded commit.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, "audience_too_large") ||
		!strings.Contains(out, fmt.Sprintf(`"recipients":%d`, maxRecipients+1)) {
		t.Fatalf("want VALIDATION_FAILED audience_too_large with the size: %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing written: %v", oh.Host.TxOps)
	}

	admin()
	oh.Host.QueryResults = []string{`{"rows":[` + strings.Join(rows, ",") + `]}`}
	out = oh.RunMain(t, main, `{"action":"count","audience":{"kind":"everyone"}}`)
	if !strings.Contains(out, fmt.Sprintf(`"max_recipients":%d`, maxRecipients)) {
		t.Fatalf("count answers the bound beside the size: %s", out)
	}
}
