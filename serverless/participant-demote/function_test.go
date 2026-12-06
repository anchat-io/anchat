//go:build !wasip1

// participant.demote runs once, however often the outbox sends it: one commit holds the role, its event,
// every feed's copy and its record, guarded on the target still being an
// ADMIN; a request found recorded is answered as it was.
//
// RULE FOR THIS FILE: every assertion traces to that contract. The guard and
// the audience are EXECUTED in tests/specs/participant-demote-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	owner = oh.NewTestGroupAccount("owner", 1)
	user2 = oh.NewTestGroupAccount("user-2", 2)
	// The head the demotion extends: user-2 admitted, then promoted — the very
	// links participant-promote's vectors carry, so the SQL specs can run the
	// promotion and then this demotion on one chain.
	genesis = oh.SignTestGroupLink("g1", nil, owner, "2026-10-04T09:00:00.000Z", owner)
	added   = oh.SignTestGroupLink("g1", &genesis, owner, "2026-10-04T10:00:00.000Z", owner, user2)
	head    = oh.SignTestGroupLink("g1", &added, owner, "2026-10-04T11:00:00.000Z", owner, user2.As(oh.RoleAdmin))
	// The demotion's link: user-2 back to MEMBER, nothing else.
	demotion = oh.SignTestGroupLink("g1", &head, owner, "2026-10-04T12:00:00.000Z", owner, user2.As(oh.RoleMember))

	body = withLink(demotion)
)

func withLink(l oh.TestGroupLink) string {
	return `{"conversation_id":"g1","target_user_id":"user-2","nonce":"n-1","base_seq":7,"group_state_link":` +
		l.JSON() + `}`
}

const isGroup = `[{"conversation_type":"GROUP"}]`

const finished = `[{"user_id":"owner","is_active":1}]`

// gatesPass: the caller is the owner, the target an admin, and the carried
// link's position free in a group. No tier gate: a downgraded admin can always
// be demoted.
var gatesPass = []string{`[{"role":"OWNER"}]`, `[{"role":"ADMIN"}]`, isGroup, `[]`}

// decoded is the request as its record digests it: without its link.
func decoded(t *testing.T, raw string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(raw), &r); err != nil {
		t.Fatal(err)
	}
	return r.digested()
}

func run(t *testing.T, tx string, reads ...string) string {
	t.Helper()
	return runBody(t, body, tx, reads...)
}

func runBody(t *testing.T, b, tx string, reads ...string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-owner"
	oh.Host.QueryResults = reads
	oh.Host.BatchResults = []string{oh.GuardReads(&head, owner, user2)}
	if tx != "" {
		oh.Host.TxResults = []string{tx}
	}
	return oh.RunMain(t, main, b)
}

func fresh(tx string, t *testing.T) string {
	return run(t, tx, append(append([]string{finished, oh.NoRecord, isGroup}, gatesPass...), oh.NothingOwed)...)
}

func TestDemote_isOneCommitOfRoleEventCopiesAndRecord(t *testing.T) {
	ack := fresh(oh.TxAuto, t)

	// MUTATION: the feed copies written after the commit (a NextSeq loop) — a
	// run that stops half-way leaves members never told, and nothing owes them.
	ops := oh.CommitWith(t, "SET role = 'MEMBER'", "INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	oh.AssertRowSeqStamped(t, ops, "SET role = 'MEMBER'", "conversation/g1")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("participant.demote", "owner", oh.RequestKey("g1", "demote", "user-2", "n-1"))) {
		t.Fatalf("the record is the caller's own key for this conversation, target and nonce; got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("the change is answered with the seq its record holds; got %s", ack)
	}
	// MUTATION: the conversation's wake published directly after the commit —
	// lost on a failure there, never sent again by a retry or the sweep.
	if !oh.HomeWakeOwed(ops, "conversation/g1") {
		t.Fatalf("the commit owes the conversation its wake; got %v", ops)
	}
}

func TestDemote_theEventAndEveryCopyAreTheRowAsTheCommitWroteIt(t *testing.T) {
	fresh(oh.TxAuto, t)

	ops := oh.CommitWith(t, "INSERT INTO events", "INSERT INTO fanout_owed")
	// MUTATION: the payload read after the commit (BuildParticipantWake) — it
	// carried another commit's row at this one's seq.
	for _, frag := range []string{"INSERT INTO events", "INSERT INTO fanout_owed"} {
		if sql := oh.SQLOf(ops, frag); !strings.Contains(sql, "'role', COALESCE(p.role") {
			t.Fatalf("%s builds its payload from the participant row in the commit: %s", frag, sql)
		}
	}
	// MUTATION: AcceptedFeeds or every row of the group — a join request still
	// pending learns the roster.
	if sql := oh.SQLOf(ops, "INSERT INTO fanout_owed"); !strings.Contains(sql, "requested_by IS NOT NULL") {
		t.Fatalf("the copies go to the participants, never a pending requester: %s", sql)
	}
}

func TestDemote_theRoleChangesOnlyWhereTheGuardHeld(t *testing.T) {
	fresh(oh.TxAuto, t)

	ops := oh.CommitWith(t, "SET role = 'MEMBER'")
	// MUTATION: w.Applied() dropped from the UPDATE — a refused demotion
	// still takes an admin's role, unannounced.
	if sql := oh.SQLOf(ops, "SET role = 'MEMBER'"); !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatalf("the role is written only where the record says it applied: %s", sql)
	}
	// MUTATION: the guard's `role = 'ADMIN'` dropped — a member "demoted"
	// again is announced at a seq it never changed at.
	if sql := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(sql, "role = 'ADMIN'") {
		t.Fatalf("the record decides on the target still being an admin: %s", sql)
	}
}

func TestDemote_aMemberAlreadyIsAnsweredDoneWithNoEvent(t *testing.T) {
	ack := fresh(oh.TxAutoRefused, t)

	// MUTATION: the refusal a CONFLICT — the client compensates a demotion
	// that stands; or announced anyway, as the old unchecked UPDATE was.
	if !strings.Contains(ack, `"ok":true`) || strings.Contains(ack, "server_seq") {
		t.Fatalf("made another way: done, with no seq; got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is woken for a demotion that changed nothing; got %v", oh.Host.Publishes)
	}
}

func TestDemote_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	// The caller has handed the group over since: a role read would refuse.
	ack := run(t, "", finished,
		oh.RecordedRow(t, decoded(t, body), true, 4, `{"result":{"server_seq":4}}`),
		oh.NothingOwed, `[{"role":"MEMBER"}]`)

	// MUTATION: BeginWrite moved below the owner gate — a retry whose answer
	// was lost is refused for a demotion that stands.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestDemote_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	other := decoded(t, body)
	other.AdminUserID = "someone-else"
	ack := run(t, "", finished, oh.RecordedRow(t, other, true, 4, `{"result":{"server_seq":4}}`))

	// MUTATION: the digest not compared — another request is answered as done.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing; got %s", ack)
	}
}

func TestDemote_aRecordThatCouldNotBeReadIsRetryableAndWritesNothing(t *testing.T) {
	ack := run(t, "", finished) // the record read fails

	// MUTATION: a failed read taken for "not made" — the demotion runs again.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-tell is retryable and writes nothing; got %s", ack)
	}
}

func TestDemote_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	ack := fresh("", t) // no transaction answer: the commit fails

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit is retryable and announces nothing; got %s publishes %v", ack, oh.Host.Publishes)
	}
}

func TestDemote_everyGateStillRefuses(t *testing.T) {
	for name, c := range map[string]struct {
		reads []string
		want  string
	}{
		// MUTATION: the owner gate removed — any member demotes.
		"not the owner": {[]string{`[{"role":"ADMIN"}]`}, `"AUTH_FORBIDDEN"`},
		// MUTATION: a failed role read taken for a refusal (as it was).
		"role unread": {[]string{``}, `"STORAGE_ERROR"`},
		// MUTATION: the target gate removed — a demotion of someone gone is
		// "done" and the client never reconciles.
		"target not in": {[]string{`[{"role":"OWNER"}]`, `[]`}, `"NOT_FOUND"`},
		"target owner":  {[]string{`[{"role":"OWNER"}]`, `[{"role":"OWNER"}]`}, `"VALIDATION_FAILED"`},
		"target unread": {[]string{`[{"role":"OWNER"}]`, ``}, `"STORAGE_ERROR"`},
	} {
		ack := run(t, oh.TxAuto, append([]string{finished, oh.NoRecord, isGroup}, c.reads...)...)
		if !strings.Contains(ack, c.want) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused %s and nothing written; got %s tx=%v", name, c.want, ack, oh.Host.TxOps)
		}
	}
}

func TestDemote_aRequestWithNoNonceIsRefused(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-owner"
	oh.Host.QueryResults = append(append([]string{finished, oh.NoRecord, isGroup}, gatesPass...), oh.NothingOwed)
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, `{"conversation_id":"g1","target_user_id":"user-2"}`)

	// MUTATION: the nonce check removed — the key is the same for every change
	// of this member's role, and the next one is answered as this one.
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a request with no nonce is refused and writes nothing; got %s", ack)
	}
}

// The right to demote is read off the CALLER's ACCEPTED row.
func TestDemote_bug916_theCallersRightIsReadOffAnAcceptedRow(t *testing.T) {
	fresh(oh.TxAuto, t)

	var roleReads []string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "SELECT role FROM conversation_participants") {
			roleReads = append(roleReads, q.Query)
		}
	}
	if len(roleReads) != 2 {
		t.Fatalf("the caller's role, then the target's; got %d reads", len(roleReads))
	}
	// MUTATION: the acceptance clause dropped from the caller's read — a PENDING
	// OWNER row demotes.
	if !strings.Contains(roleReads[0], "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") {
		t.Fatalf("the caller is read as an accepted member: %s", roleReads[0])
	}
	if strings.Contains(roleReads[1], "acceptance_status") {
		t.Fatalf("the target is any current row, as it was: %s", roleReads[1])
	}
}

// A role is a group's. A room — or a direct chat — is refused for good
// before any role is read off it: a legacy room row still saying OWNER would
// otherwise let its holder change roles on the room's id and announce it to the
// room. Nothing is written and no role is read.
func TestDemote_aRoomIsRefusedBeforeAnyRoleIsRead(t *testing.T) {
	for _, typ := range []string{"CHANNEL"} {
		// The owner read that follows would say OWNER, as a legacy room row does.
		ack := run(t, oh.TxAuto, finished, oh.NoRecord, `[{"conversation_type":"`+typ+`"}]`,
			`[{"role":"OWNER"}]`, `[{"role":"MEMBER"}]`)

		// MUTATION: the group check removed — the legacy OWNER row is authority.
		if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, "roles_are_a_groups") ||
			len(oh.Host.TxOps) != 0 || oh.Wrote() {
			t.Fatalf("%s: refused for good, nothing written; got %s", typ, ack)
		}
		for _, q := range oh.Host.Queries {
			if strings.Contains(q.Query, "SELECT role FROM conversation_participants") {
				t.Fatalf("%s: no role is read off a conversation that is no group; read %s", typ, q.Query)
			}
		}
	}
}

// A demotion is taken only from an admin's device that knew
// the last change of this member's role — promote and demote one value — and
// records itself as that change.
func TestDemote_isJudgedByWhatItsDeviceKnewAndRecordsItself(t *testing.T) {
	fresh(oh.TxAuto, t)

	ops := oh.CommitWith(t, "SET role = 'MEMBER'", "INSERT INTO state_decisions")
	// MUTATION: the decision guard dropped, its value not the member's role,
	// or its base not the request's.
	if bad := oh.DecidedBy(ops, "owner", "conversation/g1", "member-role", "user-2", nil, 7); bad != "" {
		t.Fatal(bad)
	}
	// MUTATION: the decision recorded whatever the guard said.
	if sql := oh.SQLOf(ops, "INSERT INTO state_decisions"); !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatalf("the decision is recorded only where the write applied: %s", sql)
	}
}

func TestDemote_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-owner"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isGroup}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, strings.Replace(body, `,"base_seq":7`, "", 1))

	// MUTATION: an absent base_seq taken as 0 — a demotion that cannot say what
	// it knew would be judged as one that knew nothing.
	if !strings.Contains(ack, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a demotion without base_seq is refused and writes nothing; got %s", ack)
	}
}

// The caller is still the group's owner as the commit starts —
// a hand-over landing after the read changes no role — and a miss it causes is
// refused by name (executed in tests/specs/participant-demote-sql.test.ts).
func TestDemote_b6_theCallerIsTheOwnerInTheCommitsGuard(t *testing.T) {
	fresh(oh.TxAuto, t)

	ops := oh.CommitWith(t, "SET role = 'MEMBER'")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the owner left out of the guard — the read is the only gate.
	if !strings.Contains(oh.GuardOf(ops), "gr.role = 'OWNER'") || !strings.Contains(record, oh.ReasonNotTheOwner) {
		t.Fatalf("the guard asks the caller's ownership and names its miss: %s", record)
	}
	if args := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(args, " owner g1 g1 g1 user-2 ") {
		t.Fatalf("the ownership asked is the caller's; got %s", args)
	}
}

// A demoted admin carries no group avatar's charge — what it set
// moves to the owner in the demotion's own commit, after the role changed.
// Executed in tests/specs/participant-demote-sql.test.ts.
func TestDemote_m4_theDemotedAdminsAvatarChargeMovesInTheCommit(t *testing.T) {
	fresh(oh.TxAuto, t)

	ops := oh.CommitWith(t, "SET role = 'MEMBER'")
	role, charge := -1, -1
	for i, op := range ops {
		if strings.Contains(op.SQL, "SET role = 'MEMBER'") {
			role = i
		}
		if strings.Contains(op.SQL, "SET charged_to = (SELECT c.created_by") {
			charge = i
		}
	}
	// MUTATION: the move dropped — a demoted admin stays charged for a file it
	// can no longer release. MUTATION: placed before the role changes — it reads
	// the admin as standing and moves nothing.
	if charge < 0 || charge < role {
		t.Fatalf("the charge moves after the role, in the commit: role %d, charge %d", role, charge)
	}
	if got := oh.ArgsOf(ops, "SET charged_to = (SELECT c.created_by"); !strings.HasPrefix(got, "[[conversation:g1 ") {
		t.Fatalf("this group's rows alone; got %s", got)
	}
}

// The role in the rows and the role in the chain move in one commit, or
// neither does.

func TestDemote_withoutItsLinkIsRefusedAndWritesNothing(t *testing.T) {
	ack := runBody(t, `{"conversation_id":"g1","target_user_id":"user-2","nonce":"n-1","base_seq":7}`, oh.TxAuto,
		append([]string{finished, oh.NoRecord, isGroup}, gatesPass[:2]...)...)

	// MUTATION: the link optional — the rows say MEMBER, the chain ADMIN, and
	// the demoted admin still admits and removes on every member's device.
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a demotion is never applied without its link; got %s", ack)
	}
}

func TestDemote_theLinkAndTheRoleLandInOneCommit(t *testing.T) {
	fresh(oh.TxAuto, t)

	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "SET role = 'MEMBER'", "INSERT INTO idempotency_log")
	// MUTATION: the link inserted outside the `applied` condition — a demotion
	// refused stale still claims a position.
	if sql := oh.SQLOf(ops, "INSERT INTO group_state_links"); !strings.Contains(sql, "applied = 1") {
		t.Fatalf("the link is claimed only where the demotion applies: %s", sql)
	}
	raw, _ := json.Marshal(ops)
	if !strings.Contains(string(raw), "group-state.changed") {
		t.Fatalf("the chain's move is owed to the members: %s", raw)
	}
}

func TestDemote_aLinkThatPromotesInsteadIsRefused(t *testing.T) {
	// The owner's link moves user-2 to ADMIN... from ADMIN: a rekey, no demotion.
	same := oh.SignTestGroupLink("g1", &head, owner, "2026-10-04T12:00:00.000Z", owner, user2)
	ack := runBody(t, withLink(same), oh.TxAuto, append([]string{finished, oh.NoRecord, isGroup}, gatesPass...)...)

	// MUTATION: GuardRoleChange's role not compared — a rekey rides in a
	// demotion and the chain keeps the admin the rows demoted.
	if !strings.Contains(ack, oh.LinkRefusedChangeNotAgreed) || !oh.WroteNothing() {
		t.Fatalf("the link records this demotion; got %s", ack)
	}
}
