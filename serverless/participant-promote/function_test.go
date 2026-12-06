//go:build !wasip1

// participant.promote runs once, however often the outbox sends it: one commit holds the role, its event,
// every feed's copy and its record, guarded on the target still being a
// MEMBER; a request found recorded is answered as it was.
//
// RULE FOR THIS FILE: every assertion traces to that contract. The guard and
// the audience are EXECUTED in tests/specs/participant-promote-sql.test.ts.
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
	// The head the promotion extends: the owner and user-2, a member.
	genesis = oh.SignTestGroupLink("g1", nil, owner, "2026-10-04T09:00:00.000Z", owner)
	head    = oh.SignTestGroupLink("g1", &genesis, owner, "2026-10-04T10:00:00.000Z", owner, user2)
	// The promotion's link: user-2 to ADMIN, nothing else.
	promotion = oh.SignTestGroupLink("g1", &head, owner, "2026-10-04T11:00:00.000Z", owner, user2.As(oh.RoleAdmin))

	body = withLink(promotion)
)

func withLink(l oh.TestGroupLink) string {
	return `{"conversation_id":"g1","target_user_id":"user-2","nonce":"n-1","base_seq":7,"group_state_link":` +
		l.JSON() + `}`
}

const isGroup = `[{"conversation_type":"GROUP"}]`

const finished = `[{"user_id":"owner","is_active":1}]`

// gatesPass: the caller is the owner, the target a member on a paid tier, and
// the carried link's position free in a group.
var gatesPass = []string{`[{"role":"OWNER"}]`, `[{"role":"MEMBER"}]`, `{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`, isGroup, `[]`}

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

func TestPromote_isOneCommitOfRoleEventCopiesAndRecord(t *testing.T) {
	ack := fresh(oh.TxAuto, t)

	// MUTATION: the feed copies written after the commit (a NextSeq loop) — a
	// run that stops half-way leaves members never told, and nothing owes them.
	ops := oh.CommitWith(t, "SET role = 'ADMIN'", "INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	oh.AssertRowSeqStamped(t, ops, "SET role = 'ADMIN'", "conversation/g1")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("participant.promote", "owner", oh.RequestKey("g1", "promote", "user-2", "n-1"))) {
		t.Fatalf("the record is the caller's own key for this conversation, target and nonce; got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("the change is answered with the seq its record holds; got %s", ack)
	}
	if !oh.HomeWakeOwed(ops, "conversation/g1") {
		t.Fatalf("the commit owes the conversation its wake; ops were %v", ops)
	}
}

func TestPromote_theEventAndEveryCopyAreTheRowAsTheCommitWroteIt(t *testing.T) {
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

func TestPromote_theRoleChangesOnlyWhereTheGuardHeld(t *testing.T) {
	fresh(oh.TxAuto, t)

	ops := oh.CommitWith(t, "SET role = 'ADMIN'")
	// MUTATION: w.Applied() dropped from the UPDATE — a refused promotion
	// still makes an admin, unannounced.
	if sql := oh.SQLOf(ops, "SET role = 'ADMIN'"); !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatalf("the role is written only where the record says it applied: %s", sql)
	}
	// MUTATION: the guard's `role = 'MEMBER'` dropped — an admin "promoted"
	// again is announced at a seq it never changed at.
	if sql := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(sql, "role = 'MEMBER'") {
		t.Fatalf("the record decides on the target still being a member: %s", sql)
	}
}

func TestPromote_anAdminAlreadyIsAnsweredDoneWithNoEvent(t *testing.T) {
	ack := fresh(oh.TxAutoRefused, t)

	// MUTATION: the refusal a CONFLICT — the client compensates a promotion
	// that stands; or announced anyway, as the old unchecked UPDATE was.
	if !strings.Contains(ack, `"ok":true`) || strings.Contains(ack, "server_seq") {
		t.Fatalf("made another way: done, with no seq; got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is woken for a promotion that changed nothing; got %v", oh.Host.Publishes)
	}
}

func TestPromote_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	// The caller has handed the group over since: a role read would refuse.
	ack := run(t, "", finished,
		oh.RecordedRow(t, decoded(t, body), true, 4, `{"result":{"server_seq":4}}`),
		oh.NothingOwed, `[{"role":"MEMBER"}]`)

	// MUTATION: BeginWrite moved below the owner gate — a retry whose answer
	// was lost is refused for a promotion that stands.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestPromote_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	other := decoded(t, body)
	other.AdminUserID = "someone-else"
	ack := run(t, "", finished, oh.RecordedRow(t, other, true, 4, `{"result":{"server_seq":4}}`))

	// MUTATION: the digest not compared — another request is answered as done.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing; got %s", ack)
	}
}

func TestPromote_aRecordThatCouldNotBeReadIsRetryableAndWritesNothing(t *testing.T) {
	ack := run(t, "", finished) // the record read fails

	// MUTATION: a failed read taken for "not made" — the promotion runs again.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-tell is retryable and writes nothing; got %s", ack)
	}
}

func TestPromote_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	ack := fresh("", t) // no transaction answer: the commit fails

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit is retryable and announces nothing; got %s publishes %v", ack, oh.Host.Publishes)
	}
}

func TestPromote_everyGateStillRefuses(t *testing.T) {
	for name, c := range map[string]struct {
		reads []string
		want  string
	}{
		// MUTATION: the owner gate removed — any member promotes.
		"not the owner": {[]string{`[{"role":"ADMIN"}]`}, `"AUTH_FORBIDDEN"`},
		// MUTATION: a failed role read taken for a refusal (as it was).
		"role unread": {[]string{``}, `"STORAGE_ERROR"`},
		// MUTATION: the target gate removed — a promotion of someone gone is
		// "done" and the client never reconciles.
		"target not in": {[]string{`[{"role":"OWNER"}]`, `[]`}, `"NOT_FOUND"`},
		"target owner":  {[]string{`[{"role":"OWNER"}]`, `[{"role":"OWNER"}]`}, `"VALIDATION_FAILED"`},
		"target unread": {[]string{`[{"role":"OWNER"}]`, ``}, `"STORAGE_ERROR"`},
		// MUTATION: the tier gate removed — a FREE member becomes an admin.
		"free target": {[]string{`[{"role":"OWNER"}]`, `[{"role":"MEMBER"}]`, `{"rows":[]}`, `{"rows":[{"tier":"FREE"}]}`}, `"TIER_GATE"`},
	} {
		ack := run(t, oh.TxAuto, append([]string{finished, oh.NoRecord, isGroup}, c.reads...)...)
		if !strings.Contains(ack, c.want) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused %s and nothing written; got %s tx=%v", name, c.want, ack, oh.Host.TxOps)
		}
	}
}

func TestPromote_aRequestWithNoNonceIsRefused(t *testing.T) {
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

// The right to promote is read off the CALLER's ACCEPTED row — an
// invitation or a join request still pending carries a role it holds no right
// to use. Nor does the target's: a pending
// invitee or requester is made admin of nothing.
func TestPromote_bothRolesAreReadOffAnAcceptedRow(t *testing.T) {
	run(t, oh.TxAuto, append([]string{finished, oh.NoRecord, isGroup},
		`[{"role":"OWNER"}]`, `[{"role":"MEMBER"}]`, `{"rows":[]}`, `{"rows":[{"tier":"FREE"}]}`)...)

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
	// OWNER row promotes.
	if !strings.Contains(roleReads[0], "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") {
		t.Fatalf("the caller is read as an accepted member: %s", roleReads[0])
	}
	// MUTATION: the target read as any current row — a pending invitee is promoted.
	if !strings.Contains(roleReads[1], "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") {
		t.Fatalf("the target is read as an accepted member: %s", roleReads[1])
	}
}

// A target with no accepted row (an invitation or a request still pending) is
// refused before any write, and the commit's guard asks the same of the row.
func TestPromote_aPendingInviteeIsNotPromoted(t *testing.T) {
	out := run(t, oh.TxAuto, append([]string{finished, oh.NoRecord, isGroup},
		`[{"role":"OWNER"}]`, `[]`)...)
	if !strings.Contains(out, `"NOT_FOUND"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused, nothing written; got %s tx=%v", out, oh.Host.TxOps)
	}
}

func TestPromote_theGuardAsksTheTargetToBeAnAcceptedMember(t *testing.T) {
	run(t, oh.TxAuto, append([]string{finished, oh.NoRecord, isGroup}, gatesPass...)...)
	ops := oh.CommitWith(t, "UPDATE conversation_participants")
	// MUTATION: the acceptance term dropped from the guard — an invitee whose
	// row was reset to pending between the read and the commit is promoted.
	if g := oh.GuardOf(ops); !strings.Contains(g, "role = 'MEMBER'") || !strings.Contains(g, "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") {
		t.Fatalf("the guard asks an accepted member: %s", g)
	}
}

// An accepted FREE member is refused the tier gate.
func TestPromote_bug916_aFreeTargetIsRefusedTheTierGate(t *testing.T) {
	free := run(t, oh.TxAuto, append([]string{finished, oh.NoRecord, isGroup},
		`[{"role":"OWNER"}]`, `[{"role":"MEMBER"}]`, `{"rows":[]}`, `{"rows":[{"tier":"FREE"}]}`)...)

	// MUTATION: the tier gate removed from promote — a returning FREE member is
	// an admin.
	if !strings.Contains(free, `"TIER_GATE"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a FREE target is refused the tier gate; got %s tx=%v", free, oh.Host.TxOps)
	}
}

// A role is a group's. A room — or a direct chat — is refused for good
// before any role is read off it: a legacy room row still saying OWNER would
// otherwise let its holder change roles on the room's id and announce it to the
// room. Nothing is written and no role is read.
func TestPromote_aRoomIsRefusedBeforeAnyRoleIsRead(t *testing.T) {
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

// A promotion is taken only from an admin's device that knew
// the last change of this member's role — promote and demote one value — and
// records itself as that change.
func TestPromote_isJudgedByWhatItsDeviceKnewAndRecordsItself(t *testing.T) {
	fresh(oh.TxAuto, t)

	ops := oh.CommitWith(t, "SET role = 'ADMIN'", "INSERT INTO state_decisions")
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

func TestPromote_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-owner"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isGroup}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, strings.Replace(body, `,"base_seq":7`, "", 1))

	// MUTATION: an absent base_seq taken as 0 — a promotion that cannot say what
	// it knew would be judged as one that knew nothing.
	if !strings.Contains(ack, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a promotion without base_seq is refused and writes nothing; got %s", ack)
	}
}

// The caller is still the group's owner as the commit starts —
// a hand-over landing after the read changes no role — and a miss it causes is
// refused by name (executed in tests/specs/participant-promote-sql.test.ts).
func TestPromote_b6_theCallerIsTheOwnerInTheCommitsGuard(t *testing.T) {
	fresh(oh.TxAuto, t)

	ops := oh.CommitWith(t, "SET role = 'ADMIN'")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the owner left out of the guard — the read is the only gate.
	if !strings.Contains(oh.GuardOf(ops), "gr.role = 'OWNER'") || !strings.Contains(record, oh.ReasonNotTheOwner) {
		t.Fatalf("the guard asks the caller's ownership and names its miss: %s", record)
	}
	if args := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(args, " owner g1 g1 g1 user-2 ") {
		t.Fatalf("the ownership asked is the caller's; got %s", args)
	}
}

// The role in the rows and the role in the chain move in one commit, or
// neither does.

func TestPromote_withoutItsLinkIsRefusedAndWritesNothing(t *testing.T) {
	ack := runBody(t, `{"conversation_id":"g1","target_user_id":"user-2","nonce":"n-1","base_seq":7}`, oh.TxAuto,
		append([]string{finished, oh.NoRecord, isGroup}, gatesPass[:4]...)...)

	// MUTATION: the link optional — the rows say ADMIN, the chain MEMBER, and
	// every member refuses that admin's next admission.
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a promotion is never applied without its link; got %s", ack)
	}
}

func TestPromote_theLinkAndTheRoleLandInOneCommit(t *testing.T) {
	fresh(oh.TxAuto, t)

	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "SET role = 'ADMIN'", "INSERT INTO idempotency_log")
	// MUTATION: the link inserted outside the `applied` condition — a promotion
	// refused stale, or made another way, still claims a position.
	if sql := oh.SQLOf(ops, "INSERT INTO group_state_links"); !strings.Contains(sql, "applied = 1") {
		t.Fatalf("the link is claimed only where the promotion applies: %s", sql)
	}
	// MUTATION: the chain's move not owed — members bind keys to the old head
	// until something else makes them pull.
	raw, _ := json.Marshal(ops)
	if !strings.Contains(string(raw), "group-state.changed") {
		t.Fatalf("the chain's move is owed to the members: %s", raw)
	}
}

func TestPromote_aTakenPositionIsAnsweredByNameAndWritesNothing(t *testing.T) {
	gates := append([]string{}, gatesPass...)
	gates[len(gates)-1] = `[{"author_user_id":"someone","author_sig":"other"}]`
	ack := run(t, oh.TxAuto, append([]string{finished, oh.NoRecord, isGroup}, gates...)...)

	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.LinkPositionTaken) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a lost position is the one answer the device signs again on; got %s", ack)
	}
}

func TestPromote_aLinkThatMovesAnotherMemberIsRefused(t *testing.T) {
	carol := oh.NewTestGroupAccount("carol", 3)
	head3 := oh.SignTestGroupLink("g1", &genesis, owner, "2026-10-04T10:00:00.000Z", owner, user2, carol)
	wrong := oh.SignTestGroupLink("g1", &head3, owner, "2026-10-04T11:00:00.000Z", owner, user2, carol.As(oh.RoleAdmin))
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-owner"
	oh.Host.QueryResults = append([]string{finished, oh.NoRecord, isGroup}, gatesPass...)
	oh.Host.BatchResults = []string{oh.GuardReads(&head3, owner, user2, carol)}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, withLink(wrong))

	// MUTATION: GuardRoleChange's target not compared — carol is made an admin
	// in the chain while the rows promote user-2.
	if !strings.Contains(ack, oh.ChainLinkRefused) || !strings.Contains(ack, oh.LinkRefusedChangeNotAgreed) || !oh.WroteNothing() {
		t.Fatalf("the link records this promotion and nothing else; got %s", ack)
	}
}
