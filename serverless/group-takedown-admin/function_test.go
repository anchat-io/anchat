//go:build !wasip1

// group-takedown-admin: the operator takes down a PUBLIC group — found by its slug or name with nobody named, deleted whole in
// ONE commit with the owner's delete, a notice from AnChat to every accepted
// member and the owner, the slug held and the takedown recorded; never a
// private group; once, however often it is sent.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const takedownID = "0b7f3c1e-2a4d-4e8f-9c10-5d6e7f8a9b0c"

const clock = int64(1763900000000)

func takedownBody(reason string) string {
	return `{"action":"takedown","takedown_id":"` + takedownID + `","conversation_id":"conv-1","reason":"` + reason + `"}`
}

// publicGroup is the group read: a live public group of user-1's with 3 members.
const publicGroup = `[{"conversation_type":"GROUP","created_by":"user-1","is_public":1,"deleted":0,"name":"Spam Hub","slug":"spam-hub","member_count":3}]`

// audience: everyone in the group before the delete (GroupAudienceFor).
const audience = `[{"user_id":"user-1"},{"user_id":"user-2"},{"user_id":"user-3"}]`

func admin() {
	oh.ResetHost()
	oh.Host.ClockMs = clock
}

func takingDown(t *testing.T, group, tx string) string {
	t.Helper()
	admin()
	oh.Host.QueryResults = []string{oh.NoRecord, `{"rows":` + group + `}`, audience, oh.NothingOwed}
	oh.Host.TxResults = []string{tx}
	return oh.RunMain(t, main, takedownBody("spam"))
}

func TestTakedown_isTheOwnersDeleteInOneCommitWithTheNoticeTheHoldAndItsRow(t *testing.T) {
	ack := takingDown(t, publicGroup, oh.TxAuto)
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"takedown_id":"`+takedownID+`"`) ||
		!strings.Contains(ack, `"slug":"spam-hub"`) || !strings.Contains(ack, `"member_count":3`) {
		t.Fatalf("taken down; got %s", ack)
	}
	// MUTATION: any part in a commit of its own — a group deleted with nobody
	// told, or told with nothing deleted.
	ops := oh.CommitWith(t, "SET status = 'DELETED'", "INSERT INTO system_notices", "INSERT INTO system_notice_recipients",
		"INSERT INTO group_takedowns", "INSERT INTO held_names", "INSERT INTO events", "INSERT INTO fanout_owed",
		"INSERT INTO idempotency_log")
	// The operator's record, under its own key — no account's.
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.OperatorRecordKey("group.takedown", takedownID)) {
		t.Fatalf("the record is the operator's key for this takedown; got %s", got)
	}
	// The members' copies of the owner's delete, the shape every phone knows.
	owed := oh.ArgsOf(ops, "INSERT INTO fanout_owed")
	for _, topic := range []string{"user/user-1/feed", "user/user-2/feed", "user/user-3/feed"} {
		if !strings.Contains(owed, topic) {
			t.Fatalf("every member's feed is owed the delete (%s); got %s", topic, owed)
		}
	}
	var event string
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO events") {
			for _, a := range op.Args {
				if s, ok := a.(string); ok && strings.Contains(s, `"removed_by"`) {
					event = s
				}
			}
		}
	}
	// MUTATION: user_id the operator's (nothing) — today's build reads the owner's.
	if !strings.Contains(event, `"user_id":"user-1"`) || !strings.Contains(event, `"removed_by":"anchat"`) {
		t.Fatalf("conversation.deleted names the owner and removed_by anchat; got %s", event)
	}
	if !oh.HomeWakeOwed(ops, "conversation/conv-1") {
		t.Fatal("the group's topic is owed its wake")
	}
}

func TestTakedown_theNoticeIsTheTakedownsTold_toTheAcceptedMembersAndTheOwner(t *testing.T) {
	takingDown(t, publicGroup, oh.TxAuto)
	ops := oh.CommitWith(t, "INSERT INTO system_notices")
	notice := oh.ArgsOf(ops, "INSERT INTO system_notices")
	// The notice id IS the takedown id; fixed words; no button; 30 days.
	for _, frag := range []string{takedownID, "A group was removed", "AnChat removed the public group “Spam Hub” because it broke the Terms of Use.", " takedown "} {
		if !strings.Contains(notice, frag) {
			t.Fatalf("the notice holds %q; got %s", frag, notice)
		}
	}
	var args []interface{}
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO system_notices") {
			args = op.Args
		}
	}
	if args[3] != nil || args[6].(float64)-args[5].(float64) != float64(30*24*60*60*1000) {
		t.Fatalf("no button, 30 days; got %v", args)
	}
	recipients := oh.SQLOf(ops, "INSERT INTO system_notice_recipients")
	// MUTATION: a pending invitee or a join request told; or the owner left out.
	if !strings.Contains(recipients, "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") || !strings.Contains(recipients, "created_by") {
		t.Fatalf("the accepted members and the owner are told; got %s", recipients)
	}
	// Read before the delete leaves them: the recipients and the held slug come first.
	at := func(f string) int {
		for i, op := range ops {
			if strings.Contains(op.SQL, f) {
				return i
			}
		}
		return -1
	}
	del := at("SET status = 'DELETED'")
	for _, f := range []string{"INSERT INTO system_notice_recipients", "INSERT INTO held_names", "INSERT INTO group_takedowns"} {
		// MUTATION: after the delete — nobody left to tell, no slug left to hold.
		if at(f) < 0 || at(f) > del {
			t.Fatalf("%s comes before the delete (%d, delete %d)", f, at(f), del)
		}
	}
	// Each copy goes to its account's own topic, owed under the write's own key.
	owedNotice := ""
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && strings.Contains(op.SQL, "r.user_id || '/account'") {
			raw, _ := json.Marshal(op.Args)
			owedNotice = string(raw)
		}
	}
	key := oh.OperatorRecordKey("group.takedown", takedownID)
	if !strings.HasPrefix(owedNotice, `["`+key+`"`) {
		t.Fatalf("the notice's copies are owed under the takedown's key, drained by its commit; got %s", owedNotice)
	}
}

func TestTakedown_theSlugIsHeldFromTheRowAndTheReasonStoredNeverShown(t *testing.T) {
	takingDown(t, publicGroup, oh.TxAuto)
	ops := oh.CommitWith(t, "INSERT INTO held_names")
	held := oh.SQLOf(ops, "INSERT INTO held_names")
	if !strings.Contains(held, "SELECT c.slug, 'takedown'") || !strings.Contains(held, "c.slug IS NOT NULL") ||
		!strings.Contains(held, "ON CONFLICT (name) DO NOTHING") {
		t.Fatalf("the slug is held as the row stands, once; got %s", held)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO group_takedowns"); !strings.Contains(got, " spam ") {
		t.Fatalf("the reason is stored; got %s", got)
	}
	for _, op := range ops {
		for _, a := range op.Args {
			if s, ok := a.(string); ok && (strings.Contains(s, "notice_id") || strings.Contains(s, "removed_by")) && strings.Contains(s, "spam") {
				t.Fatalf("the reason is never shown to a member: %s", s)
			}
		}
	}
}

func TestTakedown_guardedOnAPublicLiveGroup_aPrivateOrDeletedOneIsRefusedByName(t *testing.T) {
	takingDown(t, publicGroup, oh.TxAuto)
	guard := oh.GuardOf(oh.CommitWith(t, "INSERT INTO idempotency_log"))
	// MUTATION: the guard dropped — a group made private since the read is deleted.
	if !strings.Contains(guard, "COALESCE(c.is_public, 0) = 1") || !strings.Contains(guard, "c.deleted_at IS NULL") ||
		!strings.Contains(guard, "c.conversation_type = 'GROUP'") {
		t.Fatalf("the commit is guarded on a public live group; got %s", guard)
	}
	for _, c := range []struct{ group, reason string }{
		{strings.Replace(publicGroup, `"is_public":1`, `"is_public":0`, 1), "not_public"},
		{strings.Replace(publicGroup, `"deleted":0`, `"deleted":1`, 1), "already_deleted"},
		{`[]`, "no_such_group"},
		{strings.Replace(publicGroup, `"GROUP"`, `"CHANNEL"`, 1), "no_such_group"},
	} {
		ack := takingDown(t, c.group, oh.TxAuto)
		// MUTATION: a private group taken down — never the operator's.
		if !strings.Contains(ack, `"NOT_FOUND"`) || !strings.Contains(ack, c.reason) || len(oh.WriteTxs(t)) != 0 {
			t.Fatalf("%s: refused by name, nothing written; got %s", c.reason, ack)
		}
	}
	// Made private between the read and the commit: refused by the commit itself.
	ack := takingDown(t, publicGroup, oh.TxAutoRefused)
	if strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a guard that refused answers its refusal; got %s", ack)
	}
}

func TestTakedown_sentAgainIsAnsweredAsMade(t *testing.T) {
	admin()
	req := takedownRequest{TakedownID: takedownID, ConversationID: "conv-1", Reason: "spam"}
	oh.Host.QueryResults = []string{oh.RecordedRow(t, req, true, 4,
		`{"result":{"takedown_id":"`+takedownID+`","conversation_id":"conv-1","server_seq":4}}`), oh.NothingOwed}
	ack := oh.RunMain(t, main, takedownBody("spam"))
	// MUTATION: a retry read the group, found it deleted and said already_deleted.
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"deduped":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a takedown made is answered as made; got %s", ack)
	}
	// The same id with another reason is another request.
	admin()
	oh.Host.QueryResults = []string{oh.RecordedRow(t, req, true, 4, `{"result":{}}`)}
	if ack := oh.RunMain(t, main, takedownBody("illegal")); !strings.Contains(ack, "request_key_reused") {
		t.Fatalf("another takedown under the id is a CONFLICT; got %s", ack)
	}
}

func TestTakedown_refusesWhatIsNotATakedown(t *testing.T) {
	for _, body := range []string{
		strings.Replace(takedownBody("spam"), takedownID, "0B7F3C1E-2A4D-4E8F-9C10-5D6E7F8A9B0C", 1),
		strings.Replace(takedownBody("spam"), takedownID, "not-a-uuid", 1),
		takedownBody("because"),
		takedownBody(""),
		strings.Replace(takedownBody("spam"), `"conv-1"`, `""`, 1),
	} {
		admin()
		if ack := oh.RunMain(t, main, body); !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.Queries) != 0 {
			t.Fatalf("%s: refused before anything is read; got %s", body, ack)
		}
	}
}

func TestTakedown_aNameFullOfControlCharactersStillTakesItsGroupDown(t *testing.T) {
	nasty := `[{"conversation_type":"GROUP","created_by":"user-1","is_public":1,"deleted":0,"name":"\u0000\u0007Bad\n\u001b[2J\u0085Name\u0000","slug":null,"member_count":1}]`
	ack := takingDown(t, nasty, oh.TxAuto)
	// MUTATION: the name quoted raw — the notice is refused, and the group can
	// never be taken down.
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("taken down whatever its name; got %s", ack)
	}
	notice := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO system_notices"), "INSERT INTO system_notices")
	if !strings.Contains(notice, "“Bad[2JName”") {
		t.Fatalf("the name without its control characters; got %s", notice)
	}
	// Nothing but control characters: the notice names no group.
	empty := `[{"conversation_type":"GROUP","created_by":"user-1","is_public":1,"deleted":0,"name":"\u0000\u0007","slug":null,"member_count":1}]`
	takingDown(t, empty, oh.TxAuto)
	notice = oh.ArgsOf(oh.CommitWith(t, "INSERT INTO system_notices"), "INSERT INTO system_notices")
	if !strings.Contains(notice, noticeBodyNoName) {
		t.Fatalf("a name of nothing is not quoted; got %s", notice)
	}
}

func TestFind_namesAGroupNeverAPerson(t *testing.T) {
	found := `[{"conversation_id":"conv-1","name":"Spam Hub","slug":"spam-hub","public_description":null,"member_count":3,"created_at":"2026-11-01T00:00:00.000Z"}]`
	admin()
	oh.Host.QueryResults = []string{`{"rows":` + found + `}`}
	ack := oh.RunMain(t, main, `{"action":"find","slug":" Spam-Hub "}`)
	if !strings.Contains(ack, `"conversation_id":"conv-1"`) || !strings.Contains(ack, `"member_count":3`) {
		t.Fatalf("found; got %s", ack)
	}
	q := oh.Host.Queries[0]
	// The slug canonicalised and matched exactly, among public live groups.
	if q.Args != `["spam-hub"]` || !strings.Contains(q.Query, "c.slug = ?") || !strings.Contains(q.Query, "COALESCE(c.is_public, 0) = 1") {
		t.Fatalf("a canonical slug among public live groups; got %+v", q)
	}
	// MUTATION: the owner, a creator or a member selected.
	for _, bad := range []string{"created_by", "user_id", "wallet"} {
		if strings.Contains(strings.SplitN(q.Query, "FROM conversations", 2)[0], bad) {
			t.Fatalf("find selects nobody (%s): %s", bad, q.Query)
		}
	}
	admin()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	oh.RunMain(t, main, `{"action":"find","name":"Spam Hub"}`)
	if q := oh.Host.Queries[0]; !strings.Contains(q.Query, "lower(c.name) = lower(?)") || q.Args != `["Spam Hub",20]` {
		t.Fatalf("a name exactly, case-insensitively, at most 20; got %+v", q)
	}
	for _, body := range []string{`{"action":"find"}`, `{"action":"find","slug":"a-b","name":"x"}`, `{"action":"find","slug":"a"}`} {
		admin()
		if ack := oh.RunMain(t, main, body); !strings.Contains(ack, `"VALIDATION_FAILED"`) {
			t.Fatalf("%s: refused; got %s", body, ack)
		}
	}
}

func TestList_newestFirstAtMostAHundred(t *testing.T) {
	admin()
	oh.Host.QueryResults = []string{`{"rows":[{"takedown_id":"` + takedownID + `","slug":"spam-hub","reason":"spam","member_count":3,"created_at":1763900000000}]}`}
	ack := oh.RunMain(t, main, `{"action":"list"}`)
	if !strings.Contains(ack, `"takedowns":[{`) || !strings.Contains(ack, `"reason":"spam"`) {
		t.Fatalf("listed; got %s", ack)
	}
	if q := oh.Host.Queries[0]; !strings.Contains(q.Query, "ORDER BY created_at DESC") || q.Args != `[100]` {
		t.Fatalf("newest first, 100 at most; got %+v", q)
	}
}
