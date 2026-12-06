//go:build !wasip1

// group.ban runs once, however often the outbox sends it: one commit holds the ban row, the decision it
// records, the member's removal as participant-remove makes it, a pending
// request closed as join-request-reject closes it, the event, the admins'
// copies and the write's record.
//
// RULE FOR THIS FILE: every assertion traces to the group ban's design. What
// the SQL does is executed in tests/specs/group-ban-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const body = `{"change_id":"c-1","conversation_id":"g1","user_id":"user-2","removed_at":"2026-11-05T10:00:00.000Z","base_seq":7}`

const isGroup = `[{"conversation_type":"GROUP"}]`

const finished = `[{"user_id":"admin-1","is_active":1}]`

// reads: the caller, the record, the group, the caller's role, the owner read
// (nobody owns it as the target), the target's role, what the commit owes.
func reads(callerRole, targetRole string) []string {
	target := `[]`
	if targetRole != "" {
		target = `[{"role":"` + targetRole + `"}]`
	}
	return []string{finished, oh.NoRecord, isGroup, `[{"role":"` + callerRole + `"}]`, `[]`, target, oh.NothingOwed}
}

func run(t *testing.T, tx string, reads []string, payload string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.ClockMs = 1760000000000
	oh.Host.QueryResults = reads
	if tx != "" {
		oh.Host.TxResults = []string{tx}
	}
	return oh.RunMain(t, main, payload)
}

func TestBan_isOneCommitOfBanDecisionRemovalEventCopiesAndRecord(t *testing.T) {
	ack := run(t, oh.TxAuto, reads("ADMIN", "MEMBER"), body)

	// MUTATION: the removal after the commit, or the copies — a failure there
	// leaves the banned member in the group, or the admins' lists unchanged.
	ops := oh.CommitWith(t, "INSERT INTO group_bans", "INSERT INTO state_decisions", "SET left_at",
		"INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("group.ban", "admin-1", oh.RequestKey("g1", "ban", "user-2", "c-1"))) {
		t.Fatalf("the record is the caller's own key for this group, person and change; got %s", got)
	}
	// The removal is the one participant-remove makes (oh.RemoveMember): the row
	// stamped with the conversation seq, the exceptions ended.
	oh.AssertRowSeqStamped(t, ops, "SET left_at = ?, server_seq", "conversation/g1")
	if oh.SQLOf(ops, "DELETE FROM conversation_privacy_exceptions") == "" {
		t.Fatal("the removed member's exceptions end with the membership")
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("the ban is answered with the seq its record holds; got %s", ack)
	}
	// MUTATION: the wake owed whatever the event did (Write.Event's HomeWakeOp) —
	// a departure that appended nothing (a request's end, a stranger) wakes the
	// group's topic naming the person.
	if !oh.HomeEventWakeOwedWhereAppended(ops, "conversation/g1") {
		t.Fatalf("the commit owes the conversation its wake, only where its event was appended; ops were %v", ops)
	}
	// The ban rides the group's ADMINS' topic (readable by its owner and admins
	// alone); the conversation's topic carries only the ordinary removal.
	var banEvent, removedEvent oh.TxOp
	for _, op := range ops {
		if !strings.Contains(op.SQL, "INSERT INTO events") || strings.Contains(op.SQL, "commit_marks") {
			continue // (the rooms' own events stand on each room's axis)
		}
		if strings.Contains(op.SQL, "'group.ban_set'") {
			banEvent = op
		} else if strings.Contains(op.SQL, "FROM conversation_participants p") {
			removedEvent = op
		}
	}
	events := oh.ArgsOf([]oh.TxOp{banEvent}, "INSERT INTO events")
	if !strings.Contains(events, "group/g1/admins") || !strings.Contains(events, `"banned_by":"admin-1"`) ||
		!strings.Contains(events, `"user_id":"user-2"`) || !strings.Contains(events, `"banned_at":1760000000000`) {
		t.Fatalf("the ban event, on the admins' topic, carries the group, the person, who banned and when; got %s", events)
	}
	// MUTATION: the ban event on the conversation's topic — every member's device receives the ban list.
	if strings.Contains(events, "conversation/g1") {
		t.Fatalf("a ban event is never on the conversation's topic; got %s", events)
	}
	removed := oh.ArgsOf([]oh.TxOp{removedEvent}, "INSERT INTO events")
	if !strings.Contains(removed, "participant.removed") || strings.Contains(removed, "ban_set") ||
		strings.Contains(removed, "banned") {
		t.Fatalf("the conversation's event is the ordinary removal and says nothing of a ban; got %s", removed)
	}
}

func TestBan_everyStatementWaitsOnTheGuard(t *testing.T) {
	run(t, oh.TxAuto, reads("ADMIN", "MEMBER"), body)

	ops := oh.CommitWith(t, "INSERT INTO group_bans", "SET left_at", "INSERT INTO state_decisions")
	// MUTATION: w.Applied() dropped from any of them — a refused ban (stale, or
	// the caller no admin) still writes the row or removes the member.
	for _, frag := range []string{"INSERT INTO group_bans", "SET left_at = ?, server_seq",
		"SET acceptance_status = 'DECLINED'", "INSERT INTO state_decisions",
		"DELETE FROM conversation_privacy_exceptions"} {
		if sql := oh.SQLOf(ops, frag); !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
			t.Fatalf("%q runs only where the ban applied: %s", frag, sql)
		}
	}
}

func TestBan_theGuardIsTheAuthorityAndTheDecisionTogether(t *testing.T) {
	run(t, oh.TxAuto, reads("ADMIN", "MEMBER"), body)

	rec := oh.SQLOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log")
	// MUTATION: the commit trusts the early reads — an admin demoted, or a
	// target promoted, between them and the commit is banned/banning anyway.
	for _, want := range []string{"c.role IN ('OWNER', 'ADMIN')", "t.role IN ('OWNER', 'ADMIN')", "o.role = 'OWNER'",
		"FROM state_decisions"} {
		if !strings.Contains(rec, want) {
			t.Fatalf("the record decides on %q: %s", want, rec)
		}
	}
}

func TestBan_isJudgedByWhatItsDeviceKnewAndRecordsItself(t *testing.T) {
	run(t, oh.TxAuto, reads("ADMIN", "MEMBER"), body)

	ops := oh.CommitWith(t, "INSERT INTO group_bans", "INSERT INTO state_decisions")
	// MUTATION: the decision guard dropped, its value not the person's ban, or
	// its base not the request's.
	if bad := oh.DecidedBy(ops, "admin-1", "group/g1/admins", "group-ban", "user-2", nil, 7); bad != "" {
		t.Fatal(bad)
	}
}

func TestBan_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	ack := run(t, oh.TxAuto, []string{finished, oh.NoRecord, isGroup},
		strings.Replace(body, `,"base_seq":7`, "", 1))

	// MUTATION: an absent base_seq taken as 0.
	if !strings.Contains(ack, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a ban without base_seq is refused and writes nothing; got %s", ack)
	}
}

func TestBan_whoMayBan(t *testing.T) {
	for name, c := range map[string]struct {
		reads  []string
		reason string
		code   string
	}{
		// MUTATION: the admin gate removed — any member bans.
		"a member": {reads("MEMBER", "MEMBER"), "ban_not_permitted", "AUTH_FORBIDDEN"},
		"no role":  {[]string{finished, oh.NoRecord, isGroup, `[]`}, "ban_not_permitted", "AUTH_FORBIDDEN"},
		// MUTATION: the admin-on-admin rule dropped — an admin removes their peers.
		"an admin bans an admin": {reads("ADMIN", "ADMIN"), "ban_not_permitted", "AUTH_FORBIDDEN"},
		// MUTATION: the owner rule dropped (oh.RefuseOwnerRemoval).
		"the owner": {[]string{finished, oh.NoRecord, isGroup, `[{"role":"ADMIN"}]`, `[{"owned":1}]`}, "owner_not_removable", "AUTH_FORBIDDEN"},
		// MUTATION: a failed role read taken for a refusal, or a pass.
		"role unread": {[]string{finished, oh.NoRecord, isGroup, ``}, "", "STORAGE_ERROR"},
	} {
		ack := run(t, oh.TxAuto, c.reads, body)
		if !strings.Contains(ack, c.code) || !strings.Contains(ack, c.reason) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused %s %s and nothing written; got %s", name, c.code, c.reason, ack)
		}
	}
}

func TestBan_theOwnerMayBanAnAdmin(t *testing.T) {
	ack := run(t, oh.TxAuto, reads("OWNER", "ADMIN"), body)

	if !strings.Contains(ack, `"ok":true`) || len(oh.Host.TxOps) != 1 {
		t.Fatalf("the owner bans an admin in one commit; got %s", ack)
	}
}

func TestBan_oneCannotBanOneself(t *testing.T) {
	ack := run(t, oh.TxAuto, []string{finished}, strings.Replace(body, `"user-2"`, `"admin-1"`, 1))

	// MUTATION: the self check removed — an admin bans and removes themself.
	if !strings.Contains(ack, "cannot_ban_self") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused for good; got %s", ack)
	}
}

func TestBan_aRoomIsRefused(t *testing.T) {
	ack := run(t, oh.TxAuto, []string{finished, oh.NoRecord, `[{"conversation_type":"CHANNEL"}]`}, body)

	// MUTATION: a ban written for a room — a list nobody reads, and a person
	// removed from one room only.
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a ban is a group's; got %s", ack)
	}
}

func TestBan_aStaleOneIsRefusedByNameAndAnotherFactKeepsItsOwnAnswer(t *testing.T) {
	run(t, oh.TxAutoRefused, reads("ADMIN", "MEMBER"), body)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	rec := oh.SQLOf(ops, "INSERT INTO idempotency_log") + oh.ArgsOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the refusal always stale, or never: a ban refused for the
	// caller's lost admin right is told stale.
	if !strings.Contains(rec, "stale_write") || !strings.Contains(rec, "ban_not_permitted") {
		t.Fatalf("both refusals are stored, each by its name: %s", rec)
	}
}

func TestBan_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	var req request
	req.ChangeID, req.ConversationID, req.UserID = "c-1", "g1", "user-2"
	req.RemovedAt = "2026-11-05T10:00:00.000Z"
	seven := uint64(7)
	req.BaseSeq = &seven
	// The caller was demoted since: a role read would refuse.
	ack := run(t, "", []string{finished, oh.RecordedRow(t, req, true, 4, `{"result":{"server_seq":4}}`), oh.NothingOwed, `[{"role":"MEMBER"}]`}, body)

	// MUTATION: BeginWrite moved below the admin gate.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
}

func TestBan_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	ack := run(t, "", reads("ADMIN", "MEMBER"), body)

	if !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit is retryable and announces nothing; got %s", ack)
	}
}

// The departure copies go out only where this commit removed the person, so a
// ban of someone not in the group announces no departure; and a request closed
// DECLINED is told to the requester's inbox and the group's admins' topic, never
// as a removal.
func TestBan_theDepartureIsToldOnlyWhereTheCommitRemovedSomeone(t *testing.T) {
	run(t, oh.TxAuto, reads("ADMIN", "MEMBER"), body)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed")
	var owed []string
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && !strings.Contains(op.SQL, "SELECT ?, ?, ?, 'wake'") &&
			!strings.Contains(op.SQL, "SELECT 1 FROM events WHERE topic = ?") {
			owed = append(owed, op.SQL+" "+oh.ArgsOf([]oh.TxOp{op}, "INSERT INTO fanout_owed"))
		}
	}
	all := strings.Join(owed, "\n")
	for _, kind := range []string{"participant.removed-self", "participant.removed", "join-request.rejected-self",
		"join-request.rejected"} {
		if !strings.Contains(all, kind) {
			t.Fatalf("%s is owed; got %s", kind, all)
		}
	}
	for _, o := range owed {
		if strings.Contains(o, "commit_marks") {
			continue // the rooms' own copies stand on each room's axis (oramahost/rooms.go)
		}
		// MUTATION: the departure copies without the removed-here condition — a
		// ban of a person who is not a member announces their departure.
		if strings.Contains(o, "participant.removed") && !strings.Contains(o, "acceptance_status, 'ACCEPTED') != 'DECLINED'") {
			t.Fatalf("a departure copy is owed only where the commit removed someone: %s", o)
		}
		// MUTATION: the decline's copies without the DECLINED row of this commit.
		if strings.Contains(o, "join-request.rejected") && !strings.Contains(o, "p.acceptance_status = 'DECLINED'") {
			t.Fatalf("a decline copy is owed only for the row this commit declined: %s", o)
		}
	}
	// The ban rides the group's topic alone: a second stream of one value could
	// bring a lifted ban back (the row is deleted, no tombstone stays).
	for _, o := range owed {
		if strings.Contains(o, "group.ban_set") && !(strings.Contains(o, "group/g1/admins") && strings.Contains(o, "'wake'") == false && strings.Contains(o, "wake")) {
			t.Fatalf("the ban is owed as a wake of the admins' topic and as no copy anywhere else: %s", o)
		}
	}
	for _, o := range owed {
		if strings.Contains(o, "ban") && strings.Contains(o, "user/") && strings.Contains(o, "group.ban_set") {
			t.Fatalf("no feed or inbox carries the ban: %s", o)
		}
	}
}

// A ban of a person whose request is pending closes it DECLINED, and
// that close owes the group's ADMINS' topic — the one a member promoted later
// replays — and nothing on the conversation's topic, which every member syncs.
// It was the one close of a request that reached only the admins of the moment.
func TestBan_bug1218_aPendingRequestsDeclineRidesTheAdminsTopicAlone(t *testing.T) {
	run(t, oh.TxAuto, reads("ADMIN", ""), strings.Replace(body, `"user-2"`, `"asker"`, 1))

	ops := oh.CommitWith(t, "SET acceptance_status = 'DECLINED'", "INSERT INTO idempotency_log")
	// MUTATION: the decline's admins' copy dropped, or sent to the admins of this
	// moment's inboxes — a member promoted later shows a request the owner closed.
	sql := oh.JoinRequestEventOnAdminsTopic(ops, "join-request.rejected")
	if sql == "" || !strings.Contains(sql, "p.acceptance_status = 'DECLINED'") || !strings.Contains(sql, "applied = 1") {
		t.Fatalf("the decline is owed to the admins' topic, for the row this commit declined; got %v", ops)
	}
	if oh.SQLOf(ops, "a.role IN ('OWNER', 'ADMIN')") != "" {
		t.Fatal("no copy goes to the admins of this moment's own inboxes")
	}
	// MUTATION: the decline on the conversation's topic.
	for _, kind := range []string{"join-request.rejected", "join-request.rejected-self"} {
		if bad := oh.EventOnConversation(ops, kind); bad != "" {
			t.Fatalf("%s never rides the conversation's topic: %s", kind, bad)
		}
	}
	// The requester keeps their own inbox copy.
	if !strings.Contains(oh.ArgsOf(ops, "'user/' || p.user_id || '/requests'"), "join-request.rejected-self") {
		t.Fatal("the requester's inbox is told its request was declined")
	}
}
