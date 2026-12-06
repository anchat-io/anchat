//go:build !wasip1

// A want reaches the members certain to hold the key.
//
// A newcomer could not read a room. The room's key sat
// on the owner's phone, which was open — on another screen — and so never heard
// the want, which went only to devices with that chat open.
package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// The reads: caller, membership, device standing, the named authors who wrote
// here (before the commit, which owes them their wakes), then the parent.
// A call that names no holder reads no authors, and the parent takes that slot
// (both answer `[]`).
func scriptMember(authors string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-c"
	oh.Host.QueryResults = []string{
		`[{"user_id":"user-c","is_active":1}]`, // the caller
		`[{"c":1}]`,                            // a participant
		authors,                                // the named authors who wrote here
		`[]`,                                   // not a room
	}
	oh.Host.BatchResults = []string{
		`{"results":[{"rows":[{"device_id":"pixel-c","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`,
	}
	// One commit: the want rows, the signal's charge and the holders' wakes.
	oh.Host.TxResults = []string{oh.TxAuto}
	// The owed wakes' drain after it: commits that are not these tests' subject.
	oh.Host.TxAutoWhenEmpty = true
}

// The commit's answer: one exec result per statement, `affected` in order.
func commitAnswer(affected ...int) string {
	parts := make([]string, len(affected))
	for i, n := range affected {
		parts[i] = `{"kind":"exec","rows_affected":` + strconv.Itoa(n) + `}`
	}
	return `{"committed":true,"results":[` + strings.Join(parts, ",") + `]}`
}

// The query of the authors' read, wherever it ran.
func authorsQuery(t *testing.T) oh.SQLCall {
	t.Helper()
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM conversation_participants p") {
			return q
		}
	}
	t.Fatal("no authors' read ran")
	return oh.SQLCall{}
}

func accountTopics() []string {
	var topics []string
	for _, p := range oh.Host.Publishes {
		if strings.HasSuffix(p.Topic, "/account") {
			topics = append(topics, p.Topic)
		}
	}
	return topics
}

func TestArchiveWant_signalsTheAuthorsItCouldNotRead(t *testing.T) {
	scriptMember(`[{"user_id":"user-owner"}]`)

	out := oh.RunMain(t, main, `{"conversation_id":"room-1","device_id":"pixel-c","key_ids":["k-1"],`+
		`"holders":["user-owner","user-c","user-owner"]}`)

	if !strings.Contains(out, `"holders_signalled":1`) {
		t.Fatalf("the author must be signalled; got %s", out)
	}
	got := strings.Join(accountTopics(), ",")
	if got != "user/user-c/account,user/user-owner/account" {
		t.Fatalf("the asker's own account once, and the author's once; got %s", got)
	}
	// Asked about once each, and never about the asker, whose own account topic
	// is signalled anyway.
	if args := authorsQuery(t).Args; args != `["room-1","user-owner"]` {
		t.Fatalf("the authors' read must name each holder once, without the asker; got %s", args)
	}
}

func TestArchiveWant_signalsOnlyMembersWhoWroteHere(t *testing.T) {
	// The database answers which named users are members AND authors here; one
	// that is neither is not woken, whatever the asker named.
	scriptMember(`[]`)

	out := oh.RunMain(t, main, `{"conversation_id":"room-1","device_id":"pixel-c","key_ids":["k-1"],`+
		`"holders":["user-stranger"]}`)

	if !strings.Contains(out, `"holders_signalled":0`) {
		t.Fatalf("nobody the database does not vouch for; got %s", out)
	}
	if got := strings.Join(accountTopics(), ","); got != "user/user-c/account" {
		t.Fatalf("only the asker's own account; got %s", got)
	}
	last := authorsQuery(t).Query
	for _, must := range []string{
		"conversation_participants", "left_at IS NULL", "'ACCEPTED'",
		"FROM messages m", "m.sender_id = p.user_id",
	} {
		if !strings.Contains(last, must) {
			t.Fatalf("the authors' read must check %q; it was %s", must, last)
		}
	}
}

func TestArchiveWant_saysSoWhenTheAuthorsCannotBeRead(t *testing.T) {
	// "Could not read" is not "nobody": the asker posts again.
	scriptMember(``)

	out := oh.RunMain(t, main, `{"conversation_id":"room-1","device_id":"pixel-c","key_ids":["k-1"],`+
		`"holders":["user-owner"]}`)

	if !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("a failed read must be said; got %s", out)
	}
}

func TestArchiveWant_refusesTooManyHolders(t *testing.T) {
	scriptMember(`[]`)
	names := make([]string, maxHolders+1)
	for i := range names {
		names[i] = `"u` + strings.Repeat("x", i+1) + `"`
	}

	out := oh.RunMain(t, main, `{"conversation_id":"room-1","device_id":"pixel-c","key_ids":["k-1"],`+
		`"holders":[`+strings.Join(names, ",")+`]}`)

	if !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("a bounded list; got %s", out)
	}
}

// A device that still holds a group the server no longer
// counts it in reads WHY it was refused from the reason, never the words — and
// the reason is what makes it converge.
func TestBug1231_notAParticipantIsRefusedByName(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-c","is_active":1}]`, `[]`}

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"pixel-c","key_ids":["k"]}`)

	// MUTATION: the refusal without details.reason — the client is left to
	// match the message's words.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"reason":"`+oh.ReasonNotAParticipant+`"`) {
		t.Fatalf("not a participant, by name; got %s", out)
	}
}

// A membership that could not be read is not "not a member": read as
// one, the device would take a storage hiccup for its own removal.
func TestBug1231_anUnreadableMembershipIsRetryable(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-c","is_active":1}]`, ``}

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"pixel-c","key_ids":["k"]}`)

	// MUTATION: oh.IsParticipant again — a failed read answers AUTH_FORBIDDEN.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("could-not-tell is retryable; got %s", out)
	}
}

// A member could file wants for keys that do not exist. Nothing
// answered them, so nothing deleted them, and served oldest first they stood in
// front of every real want for ever. The commit now drops the conversation's
// wants past the horizon and records a want only under the device's cap.
func TestArchiveWant_m12_theCommitPrunesAndRecordsUnderTheDevicesCap(t *testing.T) {
	scriptMember(`[]`)
	oh.Host.ClockMs = 1760000000000

	oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"pixel-c","key_ids":["k-1","k-2"]}`)

	ops := oh.CommitWith(t, "DELETE FROM archive_key_wants", "INSERT INTO archive_key_wants")
	// MUTATION: the prune left out of the commit — a want for no key stays for ever.
	if ops[0].SQL != pruneWantsSQL || len(ops[0].Args) != 2 || ops[0].Args[0] != "g-1" ||
		ops[0].Args[1] != float64(1760000000000-wantHorizonMs) {
		t.Fatalf("the first statement drops the conversation's wants past the horizon; got %v", ops[0])
	}
	// MUTATION: the cap's WHERE dropped from insertWantSQL — a device files as
	// many as it likes.
	insert := oh.SQLOf(ops, "INSERT INTO archive_key_wants")
	if !strings.Contains(insert, "WHERE conversation_id = ? AND requester_device_id = ?) < ?") {
		t.Fatalf("a want is recorded only under the device's cap: %s", insert)
	}
	if args := oh.ArgsOf(ops, "INSERT INTO archive_key_wants"); !strings.Contains(args, "g-1 pixel-c 400]") {
		t.Fatalf("counted for this conversation and device, against the cap; got %s", args)
	}
}

// The answer says what was added: an id asked already, or one past the cap,
// adds nothing.
func TestArchiveWant_m12_theAnswerCountsTheWantsAdded(t *testing.T) {
	scriptMember(`[]`)
	// prune 5, the two asks 1 and 0, the charge (prune, spend), the asker's wake (owe, note).
	oh.Host.TxResults = []string{commitAnswer(5, 1, 0, 0, 1, 1, 1)}

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"pixel-c","key_ids":["k-1","k-2"]}`)

	// MUTATION: `recorded` back to len(ops) — the pruned rows, or the asks, counted as wants.
	if !strings.Contains(out, `"recorded":1`) {
		t.Fatalf("one want added; got %s", out)
	}
}

// An id is the base64 of a 32-byte hash; one far past that is not a key id.
func TestArchiveWant_m12_aKeyIdPastItsBoundIsRefusedAndWritesNothing(t *testing.T) {
	scriptMember(`[]`)

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"pixel-c","key_ids":["k-1","`+
		strings.Repeat("A", maxKeyIDLen+1)+`"]}`)

	// MUTATION: the length check removed — the id is stored and served to every member.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused, nothing written; got %s", out)
	}
}

// A call with no news wakes nobody. Every id already asked for
// (or past the cap) and no retry receipt: the want is where holders read it.
func TestArchiveWant_r12_nothingNewSignalsNobodyAndSpendsNothing(t *testing.T) {
	scriptMember(`[{"user_id":"user-owner"}]`)
	// prune, the ask (nothing new), the charge recorded nothing (no news), no wake owed for
	// either holder.
	oh.Host.TxResults = []string{commitAnswer(0, 0, 0, 0, 0, 0, 0, 0)}

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"pixel-c","key_ids":["k-1"],"holders":["user-owner"]}`)

	// MUTATION: the `recorded == 0 && !receipt` return removed — a one-key
	// loop wakes the group on every call.
	if len(oh.Host.Publishes) != 0 || !strings.Contains(out, `"signal":"nothing_new"`) || len(oh.Host.Pushes) != 0 {
		t.Fatalf("no wake, no frame; got %s publishes=%v", out, oh.Host.Publishes)
	}
	// MUTATION: the charge without its news condition — a re-ask spends the budget.
	spend := oh.SQLOf(oh.CommitWith(t, "INSERT INTO user_lookups"), "INSERT INTO user_lookups")
	if !strings.Contains(spend, "? = 1 OR EXISTS (SELECT 1 FROM archive_key_wants") {
		t.Fatalf("the charge is recorded only where the call has news: %s", spend)
	}
}

// A retry receipt is news even for a want already waiting: only the members it
// names can act on it, and only while listening.
func TestArchiveWant_r12_aRetryReceiptIsSignalledAgain(t *testing.T) {
	scriptMember(`[]`)
	// Nothing new, the receipt charged, no wake owed (the want is not new).
	oh.Host.TxResults = []string{commitAnswer(0, 0, 0, 1, 0, 0)}

	oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"pixel-c","key_ids":["k-1"],"unopenable_from":["user-x"]}`)

	// MUTATION: `receipt` dropped from signalOwed — a drifted session is never
	// reset, and the want is asked and answered unreadably for ever.
	if len(oh.Host.Publishes) == 0 {
		t.Fatal("the receipt is signalled")
	}
}

// Over the signal budget the want stands and nobody is woken; the call is
// answered ok, by name — the reconcile that asks goes on to answer others.
func TestArchiveWant_r12_overTheSignalBudgetTheWantStandsAndNobodyIsWoken(t *testing.T) {
	scriptMember(`[]`)
	// prune, one want added, the charge refused (over the budget), so no wake owed.
	oh.Host.TxResults = []string{commitAnswer(0, 1, 0, 0, 0, 0)}

	out := oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"pixel-c","key_ids":["k-1"]}`)

	// MUTATION: the budget's answer ignored — a loop of new ids wakes the group
	// without bound.
	if len(oh.Host.Publishes) != 0 || !strings.Contains(out, `"signal":"over_budget"`) || !strings.Contains(out, `"ok":true`) {
		t.Fatalf("recorded, unsignalled, answered ok by name; got %s publishes=%v", out, oh.Host.Publishes)
	}
	if !strings.Contains(strings.Join(oh.Host.TxOps, ""), oh.ArchiveWantSignalRowKey("user-c")) {
		t.Fatalf("charged to the asker's own signal budget: %v", oh.Host.TxOps)
	}
}

// The commit that records a NEW want owes each holder it signals a
// silent wake — the asker's own account and the authors who wrote here — under the
// charge it records, and at most once per holder per ArchiveWantRewakeMs.
func TestBug1551_theWantsCommitOwesEachHolderItsWake(t *testing.T) {
	scriptMember(`[{"user_id":"user-owner"}]`)
	oh.Host.ClockMs = 1760000000000

	oh.RunMain(t, main, `{"conversation_id":"room-1","device_id":"pixel-c","key_ids":["k-1"],"holders":["user-owner"]}`)

	ops := oh.CommitWith(t, "INSERT INTO archive_key_wants", "INSERT INTO user_lookups",
		"INTO fanout_owed", "INSERT INTO archive_want_wake")
	// MUTATION: the wakes owed in a commit of their own — a crash between the two
	// leaves the want with no wake, the very wait this exists to end.
	var owed, notes []oh.TxOp
	spendAt, firstWake := -1, -1
	for i, op := range ops {
		switch {
		case strings.Contains(op.SQL, "INSERT INTO user_lookups"):
			spendAt = i
		case strings.Contains(op.SQL, "INTO fanout_owed"):
			owed = append(owed, op)
			if firstWake < 0 {
				firstWake = i
			}
		case strings.Contains(op.SQL, "INSERT INTO archive_want_wake"):
			notes = append(notes, op)
		}
	}
	// MUTATION: the wakes before the charge — their condition reads a charge not yet made,
	// and no wake is ever owed.
	if spendAt < 0 || firstWake < spendAt {
		t.Fatalf("the charge comes before the wakes that read it: spend %d, first wake %d", spendAt, firstWake)
	}
	if len(owed) != 2 || len(notes) != 2 {
		t.Fatalf("one wake and one note for each holder (the asker, the author); got %d, %d", len(owed), len(notes))
	}
	if owed[0].Args[0] != oh.ArchiveWantChangeKey("user-c") || owed[1].Args[0] != oh.ArchiveWantChangeKey("user-owner") {
		t.Fatalf("each holder its own change; got %v, %v", owed[0].Args[0], owed[1].Args[0])
	}
	for _, op := range append(owed, notes...) {
		for _, must := range []string{
			"FROM archive_key_wants", "created_at = ?", // a want this call added
			"FROM user_lookups",                           // the charge this call made
			"NOT EXISTS (SELECT 1 FROM archive_want_wake", // not woken since it looked
		} {
			if !strings.Contains(op.SQL, must) {
				t.Fatalf("a wake is owed only where %q holds:\n%s", must, op.SQL)
			}
		}
	}
	// The trigger names the holder and nothing of the want: no conversation, no key, no asker.
	var trigger struct {
		Topic string `json:"topic"`
		Data  struct {
			Type string            `json:"type"`
			IDs  map[string]string `json:"ids"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(owed[1].Args[3].(string)), &trigger); err != nil {
		t.Fatal(err)
	}
	if trigger.Topic != oh.ArchiveWantedTopic || trigger.Data.Type != oh.ArchiveWantedEvent ||
		len(trigger.Data.IDs) != 1 || trigger.Data.IDs["user_id"] != "user-owner" {
		t.Fatalf("the trigger names the holder alone; got %+v", trigger)
	}
}

// A want over the budget, or one that is not new, owes no wake: the wakes' answers say so,
// and nothing is drained.
func TestBug1551_noWakeOwedIsNoWakeSent(t *testing.T) {
	scriptMember(`[]`)
	oh.Host.TxResults = []string{commitAnswer(0, 1, 0, 1, 0, 0)}

	oh.RunMain(t, main, `{"conversation_id":"g-1","device_id":"pixel-c","key_ids":["k-1"]}`)

	for _, q := range oh.Host.Queries {
		// MUTATION: every holder drained whatever the commit owed.
		if strings.Contains(q.Query, "FROM fanout_owed") {
			t.Fatalf("no wake owed, none read to send: %s", q.Query)
		}
	}
}
