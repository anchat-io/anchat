//go:build !wasip1

// block.group sets the group's block and leaves the group, in one commit
// (tickets 3173, 3155, 3123). What its statements do
// is EXECUTED by tests/specs/block-ops-sql.test.ts (vectors_test.go); this
// file holds what the function does around them.
//
// RULE FOR THIS FILE: every assertion traces to one of those contracts.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const blockBody = `{"change_id":"change-1","user_id":"user-1","conversation_id":"conv-1",` +
	`"blocked_at":"2026-09-16T10:00:00.000Z","member_seq":4,"base_seq":5}`

const finished = `[{"user_id":"user-1","is_active":1}]`

// The group, owned by someone other than the one blocking it.
const memberOfGroup = `[{"conversation_type":"GROUP","created_by":"bob"}]`

func decoded(t *testing.T) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(blockBody), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestBlockGroup_isOneCommitAnsweredFromIt(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, memberOfGroup}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}

	oh.RunMain(t, main, blockBody)

	// MUTATION: the leave, the rooms or the departure committed apart from
	// the block — a run that stops between them leaves the member in a group
	// they blocked, or in its rooms.
	ops := oh.CommitWith(t,
		"INSERT INTO group_blocks",
		"INSERT INTO commit_marks (key, name, ref, topic) SELECT ?, 'left'",
		"SET left_at = ?, server_seq",
		"FROM group_rooms gr",
		"'participant.removed'",
		"UPDATE idempotency_log SET answer",
		"INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("block.group", "user-1", "change-1")) {
		t.Fatalf("the record is the caller's own key for this block, got %s", got)
	}
	// MUTATION: the answer read after the commit — a block another device of
	// the owner changed in between answers as this one.
	for _, op := range ops {
		if strings.Contains(op.SQL, "UNION ALL") {
			t.Fatalf("nothing is read back after the commit; got %s", op.SQL)
		}
	}
	// The block is a decision on the pair, and the leave rides it: a stale
	// block leaves nobody (the leave holds only where the commit applied).
	// MUTATION: the guard dropped, or the leave not held to the commit's record.
	if bad := oh.DecidedBy(ops, "user-1", "user/user-1/blocks", "block-group", "conv-1", nil, 5); bad != "" {
		t.Fatal(bad)
	}
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO commit_marks (key, name, ref, topic) SELECT ?, 'left'"),
		"FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatal("the leave is decided only where the block applied")
	}
	if len(oh.Host.TxOps) != 2 {
		t.Fatalf("the budget's charge and one commit; got %d", len(oh.Host.TxOps))
	}
}

func TestBlockGroup_aBlockMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t), true, 7,
			`{"result":{"state":"active","server_seq":7,"deduped":false,"membership":"left"}}`),
		oh.NothingOwed,
	}

	ack := oh.RunMain(t, main, blockBody)

	// MUTATION: the record read removed — a retry leaves a member who came
	// back since.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"membership":"left"`) || !strings.Contains(ack, `"deduped":true`) {
		t.Fatalf("answered as it first was, writing nothing; got %s, tx %v", ack, oh.Host.TxOps)
	}
}

func TestBlockGroup_theOwnerIsRefusedBeforeAnythingIsWritten(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `[{"conversation_type":"GROUP","created_by":"user-1"}]`}

	ack := oh.RunMain(t, main, blockBody)

	// MUTATION: the owner gate removed — an owner leaves the group ownerless.
	if strings.Contains(ack, `"ok":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an owner blocking their own group is refused and writes nothing; got %s", ack)
	}
}

func TestBlockGroup_onlyTheMemberMayBlockForThemselves(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{`[{"user_id":"user-2","is_active":1}]`}

	ack := oh.RunMain(t, main, blockBody)

	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.Host.Queries) != 1 {
		t.Fatalf("another caller is refused before any read; got %s", ack)
	}
}

func TestBlockGroup_aRecordItCouldNotReadIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished} // the record read fails

	ack := oh.RunMain(t, main, blockBody)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, writing nothing; got %s", ack)
	}
}

// A block that leaves the group ends the member's role with the
// membership, like every other departure — an admin who blocks a group and is
// invited again is a MEMBER. Executed in tests/specs/block-ops-sql.test.ts.
func TestBlockGroup_bug916_theLeaveEndsTheRoleOnTheRowItLeaves(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, memberOfGroup}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}

	oh.RunMain(t, main, blockBody)

	ops := oh.CommitWith(t, "SET left_at = ?, server_seq")
	// MUTATION: the role left out of the leave.
	if !strings.Contains(oh.SQLOf(ops, "SET left_at = ?, server_seq"), "role = "+oh.RoleOnReturnSQL) {
		t.Fatalf("the statement that sets left_at ends the role: %v", ops)
	}
}

// A requester who blocks the group while the
// request is pending withdraws it, and a request is admins-only data. Its end
// rides the group's admins' topic as a withdrawal does; the conversation's topic,
// its wake, the members' feeds and the admins' request inboxes hear only of a
// MEMBER's departure. Executed in tests/specs/block-ops-sql.test.ts.
func TestBlockGroup_bug1218_aRequestsEndRidesTheAdminsTopicAlone(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, memberOfGroup}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}

	oh.RunMain(t, main, blockBody)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	// MUTATION: the request's end not told on the admins' topic — it lingers
	// in every admin's list, and in one promoted later.
	if sql := oh.JoinRequestEventOnAdminsTopic(ops, "join-request.closed"); sql == "" ||
		!strings.Contains(sql, "lm.name = 'left' AND "+oh.JoinRequestRowSQL("p")) {
		t.Fatalf("a request's end is owed to the admins' topic, for the row this commit left a request: %v", ops)
	}
	if bad := oh.EventOnConversation(ops, "join-request.closed"); bad != "" {
		t.Fatalf("a request's end never rides the conversation's topic: %s", bad)
	}
	// MUTATION: any member-visible copy of the departure — the event, its wake,
	// a member's feed, an admin's request inbox — not held to a member's
	// departure: every member hears that someone who was never in "left".
	n := 0
	for _, op := range ops {
		if strings.Contains(op.SQL, "FROM group_rooms gr") || strings.Contains(fmt.Sprint(op.Args), "rooms-left") {
			continue // the rooms' own departures: a requester is in no room
		}
		event := strings.Contains(op.SQL, "INSERT INTO events") && strings.Contains(op.SQL, "'participant.removed'")
		copied := false
		for _, a := range op.Args {
			copied = copied || (strings.Contains(op.SQL, "INSERT INTO fanout_owed") && a == "participant.removed")
		}
		if !event && !copied {
			continue
		}
		n++
		if !strings.Contains(op.SQL, "lm.name = 'left' AND NOT "+oh.JoinRequestRowSQL("p")) {
			t.Fatalf("a member-visible departure is told only for a member's: %s %v", op.SQL, op.Args)
		}
	}
	if n != 4 {
		t.Fatalf("the event, its wake, the feeds and the request inboxes; got %d", n)
	}
	// MUTATION: another's open request among the remaining participants — a
	// requester never admitted hears of the group's roster.
	if sql := oh.SQLOf(ops, "|| o.user_id || '/feed'"); !strings.Contains(sql, "AND NOT "+oh.JoinRequestRowSQL("o")) {
		t.Fatalf("no open request among those told: %s", sql)
	}
}

// An admin who leaves by blocking the group carries no group
// avatar's charge — moved to the owner in the leave's commit, after the row left.
func TestBlockGroup_m4_theLeaversAvatarChargeMovesInTheCommit(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, memberOfGroup}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}

	oh.RunMain(t, main, blockBody)

	ops := oh.CommitWith(t, "SET left_at = ?, server_seq")
	left, charge := -1, -1
	for i, op := range ops {
		if left < 0 && strings.Contains(op.SQL, "SET left_at = ?, server_seq") {
			left = i
		}
		if strings.Contains(op.SQL, "SET charged_to = (SELECT c.created_by") {
			charge = i
		}
	}
	// MUTATION: the move dropped from the leave, or placed before it.
	if charge < 0 || charge < left {
		t.Fatalf("the charge moves after the leave, in the commit: left %d, charge %d", left, charge)
	}
}
