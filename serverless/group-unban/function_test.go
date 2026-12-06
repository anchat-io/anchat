//go:build !wasip1

// group.unban runs once, however often the outbox sends it:
// one commit holds the deleted ban, the decision it records, the event, the
// admins' copies and the write's record. The SQL is executed in
// tests/specs/group-ban-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const body = `{"change_id":"u-1","conversation_id":"g1","user_id":"user-2","base_seq":7}`

const isGroup = `[{"conversation_type":"GROUP"}]`

const finished = `[{"user_id":"admin-1","is_active":1}]`

// reads: the caller, the record, the group, the caller's role, what the commit owes.
func reads(callerRole string) []string {
	return []string{finished, oh.NoRecord, isGroup, `[{"role":"` + callerRole + `"}]`, oh.NothingOwed}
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

func TestUnban_isOneCommitOfDeletionDecisionEventCopiesAndRecord(t *testing.T) {
	ack := run(t, oh.TxAuto, reads("ADMIN"), body)

	ops := oh.CommitWith(t, "DELETE FROM group_bans", "INSERT INTO state_decisions", "INSERT INTO events",
		"INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("group.unban", "admin-1", oh.RequestKey("g1", "unban", "user-2", "u-1"))) {
		t.Fatalf("the record is the caller's own key for this group, person and change; got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("answered with the seq its record holds; got %s", ack)
	}
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO events"), "group.ban_lifted") {
		t.Fatalf("the event is the lifting; got %s", oh.ArgsOf(ops, "INSERT INTO events"))
	}
	// MUTATION: w.Applied() dropped — a refused unban (stale) still lifts the ban.
	for _, frag := range []string{"DELETE FROM group_bans", "INSERT INTO state_decisions"} {
		if sql := oh.SQLOf(ops, frag); !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
			t.Fatalf("%q runs only where the unban applied: %s", frag, sql)
		}
	}
}

func TestUnban_isJudgedByWhatItsDeviceKnewAndRecordsItself(t *testing.T) {
	run(t, oh.TxAuto, reads("OWNER"), body)

	ops := oh.CommitWith(t, "DELETE FROM group_bans", "INSERT INTO state_decisions")
	// MUTATION: the decision guard dropped, or its value not the ban's: the same
	// kind and entity as the ban, so an unban and a ban order each other.
	if bad := oh.DecidedBy(ops, "admin-1", "group/g1/admins", "group-ban", "user-2", nil, 7); bad != "" {
		t.Fatal(bad)
	}
}

func TestUnban_theGuardIsAnAdminAndABanThatStands(t *testing.T) {
	run(t, oh.TxAuto, reads("ADMIN"), body)

	rec := oh.SQLOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log")
	// MUTATION: either half dropped — an unban by a demoted admin, or an event
	// for a ban that was never there.
	for _, want := range []string{"role IN ('OWNER', 'ADMIN')", "FROM group_bans", "stale_write", "ban_not_permitted"} {
		if !strings.Contains(rec, want) {
			t.Fatalf("the record decides on %q: %s", want, rec)
		}
	}
}

func TestUnban_whoMayLiftABan(t *testing.T) {
	for name, rs := range map[string][]string{
		"a member": reads("MEMBER"),
		"no role":  {finished, oh.NoRecord, isGroup, `[]`},
	} {
		ack := run(t, oh.TxAuto, rs, body)
		// MUTATION: the admin gate removed — any member lifts bans.
		if !strings.Contains(ack, "ban_not_permitted") || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused and nothing written; got %s", name, ack)
		}
	}
}

func TestUnban_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	ack := run(t, oh.TxAuto, []string{finished, oh.NoRecord}, strings.Replace(body, `,"base_seq":7`, "", 1))

	if !strings.Contains(ack, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an unban without base_seq is refused and writes nothing; got %s", ack)
	}
}

// A person who is not banned (done already, with no event or seq) and an unban
// whose admin was demoted are told apart by the commit itself: executed in
// tests/specs/group-ban-sql.test.ts.

func TestUnban_aRoomIsRefused(t *testing.T) {
	ack := run(t, oh.TxAuto, []string{finished, oh.NoRecord, `[{"conversation_type":"CHANNEL"}]`}, body)

	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a ban is a group's; got %s", ack)
	}
}
