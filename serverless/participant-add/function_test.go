//go:build !wasip1

// participant.add runs once, however often the outbox sends it: one commit holds its signed link, the invitations in one set-based statement, the event, the
// copies to the invitees' feeds, the push trigger and the chain's
// announcement, and its record; a current member named again is left as they
// are; a lost link position is named; a request found recorded is answered as
// it was.
//
// RULE FOR THIS FILE: every assertion traces to that contract. What the SQL
// does is executed in tests/specs/participant-add-sql.test.ts.
package main

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	admin = oh.NewTestGroupAccount("admin-1", 1)
	user2 = oh.NewTestGroupAccount("user-2", 2)
	user3 = oh.NewTestGroupAccount("user-3", 3)

	genesis = oh.SignTestGroupLink("g1", nil, admin, "2026-10-04T09:00:00.000Z", admin)
	addLink = oh.SignTestGroupLink("g1", &genesis, admin, "2026-10-04T10:00:00.000Z", admin, user2, user3)

	signedAdd = `{"conversation_id":"g1","admin_user_id":"admin-1","user_ids":["user-3","user-2"],` +
		`"joined_at":"2026-10-04T10:00:00.000Z","group_state_link":` + addLink.JSON() + `}`

	unsignedAdd = `{"conversation_id":"g1","admin_user_id":"admin-1","user_ids":["user-2","user-3","user-2"],` +
		`"joined_at":"2026-10-04T10:00:00.000Z"}`

	ours = `[{"author_user_id":"admin-1","author_sig":"` + addLink.Link.AuthorSig + `"}]`

	// addOnlyUser3: a link over the genesis that adds user-3 alone.
	addOnlyUser3 = oh.SignTestGroupLink("g1", &genesis, admin, "2026-10-04T10:00:00.000Z", admin, user3)
)

// signedAddOf is the admission of user-3 and user-2 carrying `link`.
func signedAddOf(link oh.TestGroupLink) string {
	return `{"conversation_id":"g1","admin_user_id":"admin-1","user_ids":["user-3","user-2"],` +
		`"joined_at":"2026-10-04T10:00:00.000Z","group_state_link":` + link.JSON() + `}`
}

const finished = `[{"user_id":"admin-1","is_active":1}]`

// isAGroup: the conversation is a group (oh.RefuseNotAGroup).
const isAGroup = `[{"conversation_type":"GROUP"}]`

// The reads before the link: the caller, the record (then the budget's commit),
// that it is a group, the admin role, the owner and the owner's tier (no
// profile, no subscription), the members present, the seats taken.
func gateReads(seats int) []string {
	return []string{finished, oh.NoRecord, isAGroup, `[{"role":"ADMIN"}]`,
		`{"rows":[{"created_by":"admin-1"}]}`, `{"rows":[]}`, `{"rows":[]}`,
		`[]`, `{"rows":[{"c":` + strconv.Itoa(seats) + `}]}`}
}

// known: how many of the invitees are finished accounts.
func known(n int) string { return `{"rows":[{"n":` + strconv.Itoa(n) + `}]}` }

// A signed admission's reads: the gates, then the link's conversation type and
// position, then the invitees. No block is read before the commit:
// who may be invited is decided inside it.
func signedReads(position string) []string {
	return append(gateReads(1), isAGroup, position, known(2))
}

func unsignedReads() []string { return append(gateReads(1), known(2)) }

// budget: the invitation budget's commit, which spends one.
const budget = oh.TxAuto

// writes is every write but the budget's: what the admission itself wrote.
func writes(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, w := range oh.WriteTxs(t) {
		if !strings.Contains(w, "user_lookups") {
			out = append(out, w)
		}
	}
	return out
}

func guardReads() []string { return []string{oh.GuardReads(&genesis, admin, user2, user3)} }

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func index(ops []oh.TxOp, fragment string) int {
	for i, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			return i
		}
	}
	return -1
}

// The first change statement: two seq statements and the record before it.
const firstChange = 3

func TestAdd_isOneCommitWithItsLinkInvitationsCopiesAndRecord(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	// MUTATION: the invitees' feeds, the push or the chain's announcement sent
	// after the commit — lost on a failure there, sent again by a retry.
	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "INSERT INTO conversation_participants",
		"INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	claim, members := index(ops, "INSERT INTO group_state_links"), index(ops, "INSERT INTO conversation_participants")
	// MUTATION: the claim after the members.
	if claim != firstChange || members != firstChange+1 {
		t.Fatalf("the link is the first change, the members the next: claim %d members %d", claim, members)
	}
	if strings.Contains(strings.ToUpper(ops[claim].SQL), "ON CONFLICT") {
		t.Fatalf("a taken position must fail the claim: %s", ops[claim].SQL)
	}
	// MUTATION: a statement per member — a big batch breaks the commit's limit.
	// The members are one JSON array, a parameter however many.
	if n := strings.Count(strings.Join(oh.Host.TxOps, ""), "INSERT INTO conversation_participants"); n != 1 ||
		!strings.Contains(oh.ArgsOf(ops, "INSERT INTO conversation_participants"), `["user-3","user-2"]`) {
		t.Fatalf("every member in one statement, one row each; got %d: %s", n, ops[members].SQL)
	}
	// MUTATION: a current member flipped back to PENDING by the upsert.
	if !strings.Contains(ops[members].SQL, "WHERE NOT (conversation_participants.left_at IS NULL") {
		t.Fatalf("a current member is left as they are: %s", ops[members].SQL)
	}
	// MUTATION: without it re-inviting a former member erases that they were
	// one.
	if !strings.Contains(ops[members].SQL, oh.EverMemberKeptSQL) ||
		!strings.Contains(ops[members].SQL, "server_seq = excluded.server_seq") {
		t.Fatalf("a re-invite keeps ever_member and records the new seq")
	}
	oh.AssertRowSeqStamped(t, ops, "INSERT INTO conversation_participants", "conversation/g1")
	key := oh.RecordKey("participant.add", "admin-1", oh.RequestKey("g1", "add", "2026-10-04T10:00:00.000Z",
		`["user-2","user-3"]`))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, key) {
		t.Fatalf("the record is keyed on every field the admission acts on, got %s", got)
	}
	owed := oh.ArgsOf(ops, "INSERT INTO fanout_owed")
	for _, want := range []string{"conversation.created", "participants.added", "publish", "group-state.changed"} {
		// MUTATION: each copy dropped in turn.
		if !strings.Contains(owed, want) {
			t.Fatalf("the admission owes %s; got %s", want, owed)
		}
	}
	if !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("answered at the seq its record holds; got %s", ack)
	}
	// The answer's `added` and `skipped_count` are built by the commit over the
	// state the invitations were written on (executed in
	// tests/specs/participant-add-sql.test.ts), never from a read before it.
	answer := oh.SQLOf(ops, "UPDATE idempotency_log SET answer")
	admitted := oh.InviteeNotBlockingGroup("j.value", "g1")
	if !strings.Contains(answer, "'added'") || !strings.Contains(answer, "'skipped_count'") ||
		!strings.Contains(answer, admitted.SQL) {
		t.Fatalf("the answer is built in the commit from the same predicate; got %s", answer)
	}
	// MUTATION: the conversation's wake published directly after the commit —
	// lost on a failure there, never sent again by a retry or the sweep.
	if !oh.HomeWakeOwed(ops, "conversation/g1") {
		t.Fatalf("the commit owes the conversation its wake; got %v", ops)
	}
}

// Who may be invited is decided INSIDE the commit — in the guard, in
// the statement that writes the invitations, in the link's claim — never from a
// read before it, which a block landing in between was not seen by. What the
// SQL does with a block is executed in tests/specs/participant-add-sql.test.ts.
func TestAdd_bug784_nothingIsReadBeforeTheCommitAboutBlocks(t *testing.T) {
	for name, body := range map[string]string{"unsigned": unsignedAdd, "signed": signedAdd} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-admin"
		oh.Host.QueryResults = unsignedReads()
		if name == "signed" {
			oh.Host.QueryResults = signedReads(`[]`)
			oh.Host.BatchResults = guardReads()
		}
		oh.Host.TxResults = []string{budget, oh.TxAuto}

		oh.RunMain(t, main, body)

		// MUTATION: the block read back before the commit — a block landing
		// between the read and the insert admits the person who just blocked.
		for _, q := range oh.Host.Queries {
			if strings.Contains(q.Query, "group_blocks") {
				t.Fatalf("%s: no block is read before the commit: %s", name, q.Query)
			}
		}
	}
}

func TestAdd_bug784_theInviteeCheckSitsInsideTheInsertAndTheGuard(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = unsignedReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	oh.RunMain(t, main, unsignedAdd)

	ops := oh.CommitWith(t, "INSERT INTO conversation_participants", "INSERT INTO idempotency_log")
	admitted := oh.InviteeNotBlockingGroup("j.value", "g1")
	// MUTATION: the predicate dropped from the insert — someone who blocked
	// the group is invited into it.
	members := oh.SQLOf(ops, "INSERT INTO conversation_participants")
	if !strings.Contains(members, "WHERE "+admitted.SQL+" AND EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)") {
		t.Fatalf("a row is written only for an invitee who has not blocked: %s", members)
	}
	// The invitees are named once each, in order: the same array for the
	// insert and for the answer.
	args := oh.ArgsOf(ops, "INSERT INTO conversation_participants")
	if !strings.Contains(args, `["user-2","user-3"]`) || strings.Count(args, "user-3") != 1 {
		t.Fatalf("a member named twice is invited once; got %s", args)
	}
	// MUTATION: the guard removed — a refused admission still writes.
	guard := oh.AnyInviteeAdmitted(`["user-2","user-3"]`, "g1")
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO idempotency_log"), guard.SQL) {
		t.Fatalf("the admission applies only where somebody may be invited: %s", oh.SQLOf(ops, "INSERT INTO idempotency_log"))
	}
}

func TestAdd_bug784_theLinkIsClaimedUnderTheSamePredicate(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	oh.RunMain(t, main, signedAdd)

	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "INSERT INTO idempotency_log")
	every := oh.EveryInviteeAdmitted(`["user-3","user-2"]`, "g1")
	// MUTATION: the link claimed plainly, or only where the admission applied —
	// the chain then names a member the group refused.
	claim := oh.SQLOf(ops, "INSERT INTO group_state_links")
	applied := oh.Cond{SQL: `EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)`}
	linkAdmits := oh.LinkAddsOnlyAdmitted(`["user-2","user-3"]`, "g1")
	if !strings.HasSuffix(strings.TrimSpace(claim), "WHERE "+applied.SQL+" AND "+every.SQL+" AND "+linkAdmits.SQL) {
		t.Fatalf("the link is claimed only where every member it names may be admitted: %s", claim)
	}
	// MUTATION: a signed admission guarded as an unsigned one (somebody, not
	// everybody) — the rest are added and the chain attests the missing.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO idempotency_log"), every.SQL) {
		t.Fatalf("a signed admission is all or nothing: %s", oh.SQLOf(ops, "INSERT INTO idempotency_log"))
	}
	if strings.Contains(strings.ToUpper(claim), "ON CONFLICT") {
		t.Fatalf("a taken position must still fail the claim: %s", claim)
	}
}

func TestAdd_bug784_aSignedAdmissionWithABlockedTargetIsRefusedWhole(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAutoRefused}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	// MUTATION: the all-or-nothing rule removed, or its refusal answered done.
	if !strings.Contains(ack, `"USER_BLOCKED"`) || !strings.Contains(ack, oh.SomeInviteeBlocked) ||
		strings.Contains(ack, "user-3") || strings.Contains(ack, "user-2") || strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("refused whole, for good, naming nobody; got %s", ack)
	}
}

func TestAdd_bug784_everyoneBlockedIsRefusedAndToldApartFromSomeone(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = unsignedReads()
	oh.Host.TxResults = []string{budget, oh.TxAutoRefused}

	ack := answeredOnce(t, oh.RunMain(t, main, unsignedAdd))

	if !strings.Contains(ack, `"USER_BLOCKED"`) || !strings.Contains(ack, oh.AllInviteesBlocked) ||
		strings.Contains(ack, oh.SomeInviteeBlocked) {
		t.Fatalf("nobody to add is refused as such; got %s", ack)
	}
}

func TestAdd_bug784_everyChangeRunsOnlyWhereTheAdmissionApplied(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	oh.RunMain(t, main, signedAdd)

	// MUTATION: a statement without the record's applied flag — a refused
	// admission still writes its link or its members.
	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "INSERT INTO conversation_participants")
	for _, f := range []string{"INSERT INTO group_state_links", "INSERT INTO conversation_participants"} {
		if sql := oh.SQLOf(ops, f); !(strings.Contains(sql, " AND EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)") ||
			strings.Contains(sql, "WHERE EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)")) {
			t.Fatalf("%s must run only where the admission applied: %s", f, sql)
		}
	}
}

func TestAdd_aPositionTakenBeforeTheCommitIsNamedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[{"author_user_id":"bob","author_sig":"other"}]`)
	oh.Host.TxResults = []string{budget}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	if !strings.Contains(ack, oh.LinkPositionTaken) || len(writes(t)) != 0 {
		t.Fatalf("a lost position is named and nothing written; got %s", ack)
	}
}

func TestAdd_aPositionTakenAtTheCommitIsNamed(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, failedAt(firstChange)}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	// MUTATION: Taken removed — the race answers `taken`, which the client does
	// not sign again: the admission fails for good.
	if !strings.Contains(ack, oh.LinkPositionTaken) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a lost race is named, nothing announced; got %s", ack)
	}
}

func TestAdd_aParticipantIdAnotherRowHoldsIsTakenNotALostPosition(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, failedAt(firstChange + 1)}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	// MUTATION: Taken answering every index — the client signs again, forever,
	// a link that never lost its position.
	if !strings.Contains(ack, `"taken"`) || strings.Contains(ack, oh.LinkPositionTaken) {
		t.Fatalf("only the claim is a lost position; got %s", ack)
	}
}

func TestAdd_theCallersLinkHeldByAnOverlappingSendIsAnsweredFromItsRecord(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	reads := append(gateReads(1), `[{"conversation_type":"GROUP"}]`, ours)
	oh.Host.QueryResults = append(reads,
		oh.RecordedRow(t, decoded(t, signedAdd).digested(), true, 5, `{"result":{"added":["user-3","user-2"],"server_seq":5}}`),
		oh.NothingOwed)
	oh.Host.TxResults = []string{budget}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	// MUTATION: the record not read again — the overlapping send is answered
	// chain_position_taken, and the client signs again an admission that landed.
	if !strings.Contains(ack, `"deduped":true`) || len(writes(t)) != 0 {
		t.Fatalf("answered as the send that committed, nothing written; got %s", ack)
	}
}

func TestAdd_theCallersLinkHeldByAnotherChangeIsALostPosition(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	reads := append(gateReads(1), `[{"conversation_type":"GROUP"}]`, ours)
	oh.Host.QueryResults = append(reads, oh.NoRecord)
	oh.Host.TxResults = []string{budget}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	// MUTATION: Ours taken for this admission — members announced with no
	// commit of its own, past the block filter.
	if !strings.Contains(ack, oh.LinkPositionTaken) || len(writes(t)) != 0 {
		t.Fatalf("a position this admission does not hold is lost; got %s", ack)
	}
}

func TestAdd_aRequestMadeAlreadyIsAnsweredAsItWasForAGroupFullNow(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	// No gate reads scripted: the replay is answered before the admin and
	// member-limit gates.
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, signedAdd).digested(), true, 4, `{"result":{"added":["user-3","user-2"],"server_seq":4}}`),
		oh.NothingOwed}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	// MUTATION: BeginWrite's answer ignored — the retry writes the invitations
	// again, putting back anyone removed since.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was and writes nothing; got %s", ack)
	}
}

func TestAdd_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	other := decoded(t, signedAdd)
	other.AdminUserID = "admin-x"
	oh.Host.QueryResults = []string{finished, oh.RecordedRow(t, other.digested(), true, 4, `{"result":{"server_seq":4}}`)}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	// MUTATION: the request handed to BeginWrite as less than it decoded (its
	// nonce): the conflict is the builder's (oramahost kills its own mutation);
	// the function's part is handing it the whole request — killed by the replay
	// test, whose recorded digest is the whole request's.
	if !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused; got %s", ack)
	}
}

func TestAdd_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	// MUTATION: BeginWrite's answer ignored (`if done` removed) — the write
	// runs on past a record it could not read.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("refused retryably, nothing written; got %s", ack)
	}
}

func TestAdd_theGatesStillRefuse(t *testing.T) {
	notAdmin := gateReads(1)
	notAdmin[3] = `[]`
	for name, c := range map[string]struct {
		reads []string
		code  string
	}{
		"not an admin":  {notAdmin, "AUTH_FORBIDDEN"},
		"a full group":  {gateReads(5), "TIER_GATE"},
		"no such group": {append(gateReads(1)[:4], `{"rows":[]}`), "NOT_FOUND"},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-admin"
		oh.Host.QueryResults = c.reads
		oh.Host.TxResults = []string{budget}

		ack := answeredOnce(t, oh.RunMain(t, main, unsignedAdd))

		// MUTATION: each gate removed in turn.
		if !strings.Contains(ack, c.code) || len(writes(t)) != 0 {
			t.Fatalf("%s: refused %s, nothing written; got %s", name, c.code, ack)
		}
	}
}

// A paid creator's public group holds up to 1024
// accepted members. The early read names the ceiling apart from the plan's cap
// (CONFLICT group_max_members, never TIER_GATE: no upgrade lifts it).
func TestAdd_aPaidGroupStopsAtItsCeiling(t *testing.T) {
	paid := func(seats int, row string) []string {
		reads := gateReads(seats)
		reads[4] = row
		reads[6] = `{"rows":[{"tier":"PREMIUM"}]}`
		return reads
	}
	for name, c := range map[string]struct {
		reads   []string
		refused bool
		limit   int
	}{
		// The admission names two new members (user-2, user-3).
		"1022 and two fit":                {paid(1022, `{"rows":[{"created_by":"admin-1"}]}`), false, 0},
		"1023 and two pass 1024":          {paid(1023, `{"rows":[{"created_by":"admin-1"}]}`), true, 1024},
		"a paid group is past five, fine": {paid(6, `{"rows":[{"created_by":"admin-1"}]}`), false, 0},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-admin"
		oh.Host.QueryResults = append(c.reads, known(2))
		oh.Host.TxResults = []string{budget, oh.TxAuto}

		ack := oh.RunMain(t, main, unsignedAdd)

		refusedHere := strings.Contains(ack, `"CONFLICT"`) && strings.Contains(ack, oh.ReasonGroupMaxMembers)
		// MUTATION: the ceiling not read early — the admission goes to the commit.
		// MUTATION: the TIER_GATE answered for it — an upgrade offered that lifts nothing.
		if refusedHere != c.refused || strings.Contains(ack, "TIER_GATE") {
			t.Fatalf("%s: refused at the ceiling %v; got %s", name, c.refused, ack)
		}
		if c.refused && (!strings.Contains(ack, `"limit":`+strconv.Itoa(c.limit)) || len(writes(t)) != 0) {
			t.Fatalf("%s: names the limit %d and writes nothing; got %s", name, c.limit, ack)
		}
	}
}

func TestAdd_onlyAsOneself(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{`[{"user_id":"admin-2","is_active":1}]`}

	ack := answeredOnce(t, oh.RunMain(t, main, unsignedAdd))

	// MUTATION: the caller check removed — an admission in another admin's name.
	if !strings.Contains(ack, "AUTH_FORBIDDEN") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused, nothing written; got %s", ack)
	}
}

// The members are keyed as a set: the same members in another order, or one
// named twice, are the same admission.
func TestAdd_theMembersAreKeyedAsASet(t *testing.T) {
	// MUTATION: the sort removed from usersKey.
	if usersKey([]string{"b", "a", "", "a"}) != usersKey([]string{"a", "b"}) {
		t.Fatal("order, repeats and blanks do not change the admission")
	}
	if usersKey([]string{"a\x00b"}) == usersKey([]string{"a", "b"}) {
		t.Fatal("no member's id may read as two")
	}
}

// failedAt is a commit the host rolled back at statement `i` on a constraint.
func failedAt(i int) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "UNIQUE constraint failed", "code": "CONSTRAINT_VIOLATION"}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}

// answeredOnce: a run gives one answer. A function that went on after
// BeginWrite answered — its `done` ignored — answers twice.
func answeredOnce(t *testing.T, ack string) string {
	t.Helper()
	if n := strings.Count(ack, `{"ok":`); n != 1 {
		t.Fatalf("one answer per run; got %d: %s", n, ack)
	}
	return ack
}

// A re-invitation starts as a MEMBER whatever the old row held — an
// admin who left is promoted again through participant-promote, which holds
// the paid-tier rule — except the group's owner by created_by. The statement is
// executed in tests/specs/participant-add-sql.test.ts and
// tests/specs/participant-role-return.test.ts.
func TestAdd_bug916_aReInvitationResetsTheRoleOnTheRowItRevives(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = unsignedReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	oh.RunMain(t, main, unsignedAdd)

	ops := oh.CommitWith(t, "INSERT INTO conversation_participants")
	members := index(ops, "INSERT INTO conversation_participants")
	conflict := strings.Index(ops[members].SQL, "ON CONFLICT")
	// MUTATION: the conflict branch leaving the old role alone — the returning
	// admin is an admin on the invitation.
	if conflict < 0 || !strings.Contains(ops[members].SQL[conflict:], "role = "+oh.RoleOnReturnSQL) {
		t.Fatalf("a re-invitation resets the role on the row it revives: %s", ops[members].SQL)
	}
}

// The admission's authority is its commit. Each attack below went
// through on the code before it (stated per test); the guard's SQL is executed
// in tests/specs/participant-add-sql.test.ts.

// overBudget is the budget's commit finding no slot: the spend recorded nothing.
const overBudget = `{"committed":true,"results":[{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":0}]}`

// B-5: every admission is charged to the admin's budget, after the record, and
// an admission over it reads nothing more and writes nothing. Old code: no
// budget at all — a re-invite pushed the invitee every time.
func TestAdd_b5_anAdmissionOverTheInviteBudgetIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = unsignedReads()
	oh.Host.TxResults = []string{overBudget, `{"rows":[]}`, `{"rows":[{"hour_limit":30}]}`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[]},{"rows":[{"hour_limit":30}]}]}`}

	ack := answeredOnce(t, oh.RunMain(t, main, unsignedAdd))

	if !strings.Contains(ack, `"RATE_LIMITED"`) || !strings.Contains(ack, oh.ReasonGroupInviteBudget) ||
		!strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("over budget is RATE_LIMITED by name, retryable; got %s", ack)
	}
	if len(writes(t)) != 0 || len(oh.Host.Queries) != 2 {
		t.Fatalf("nothing past the record is read or written; reads %v", oh.Host.Queries)
	}
	if !strings.Contains(strings.Join(oh.Host.TxOps, ""), "group-invite:admin-1") {
		t.Fatalf("charged to the admin's own invitation budget: %v", oh.Host.TxOps)
	}
}

// B-6, B-4: the admin's right and the group's seats are terms of the commit's
// guard, each refused by name. Old code: both read before the commit only — an
// admin demoted between the read and the commit still invited, and two
// admissions racing for a Free group's last seats both landed.
func TestAdd_b4b6_theAdminsRightAndTheSeatsAreInTheGuard(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = unsignedReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	oh.RunMain(t, main, unsignedAdd)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log", "INSERT INTO conversation_participants")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	guard := oh.GuardOf(ops)
	for _, want := range []string{"gr.role IN ('OWNER', 'ADMIN')", "acceptance_status = 'ACCEPTED')\n\t        + (SELECT COUNT(*) FROM json_each(?)"} {
		if !strings.Contains(guard, want) {
			t.Fatalf("the guard holds %q: %s", want, guard)
		}
	}
	for _, want := range []string{"'" + oh.ReasonGroupFull + "'", "'" + oh.ReasonNotAnAdmin + "'"} {
		if !strings.Contains(record, want) {
			t.Fatalf("the refusal names %q: %s", want, record)
		}
	}
	if args := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(args, " FREE ") {
		t.Fatalf("the creator's tier is bound into the seat count: %s", args)
	}
}

// B-9: a request naming more people than one admission takes, or someone who
// is no finished account, is refused before anything is spent or written. Old
// code: any number of ids, none checked to exist.
func TestAdd_b9_tooManyOrUnknownInviteesAreRefused(t *testing.T) {
	ids := make([]string, oh.MaxInviteesPerAdmission+1)
	for i := range ids {
		ids[i] = `"u-` + strconv.Itoa(i) + `"`
	}
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	ack := answeredOnce(t, oh.RunMain(t, main, `{"conversation_id":"g1","admin_user_id":"admin-1","user_ids":[`+
		strings.Join(ids, ",")+`],"joined_at":"2026-10-04T10:00:00.000Z"}`))
	if !strings.Contains(ack, "too_many_invitees") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("too many invitees is refused up front; got %s", ack)
	}

	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	reads := unsignedReads()
	reads[len(reads)-1] = known(1)
	oh.Host.QueryResults = reads
	oh.Host.TxResults = []string{budget}
	ack = answeredOnce(t, oh.RunMain(t, main, unsignedAdd))
	if !strings.Contains(ack, "unknown_invitee") || len(writes(t)) != 0 {
		t.Fatalf("an invitee nobody holds is refused, nothing written; got %s", ack)
	}
}

// An admission names a GROUP, never one of its rooms: IsAdmin reads a room's
// rights off its group, so an admin wrote PENDING rows straight into a room.
// Old code: no conversation type was read.
func TestAdd_aRoomIsNoGroupToInviteInto(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	reads := unsignedReads()
	reads[2] = `[{"conversation_type":"CHANNEL"}]`
	oh.Host.QueryResults = reads
	oh.Host.TxResults = []string{budget}

	ack := answeredOnce(t, oh.RunMain(t, main, unsignedAdd))

	if !strings.Contains(ack, "roles_are_a_groups") || len(writes(t)) != 0 {
		t.Fatalf("a room's id is refused, nothing written; got %s", ack)
	}
}

// The link's claim (adds) is held, IN THE COMMIT, to the rows the
// commit writes — nobody it adds is a current, accepted member, the row the
// upsert leaves alone. One predicate for both, in the guard and in the claim,
// refused whole by name. What the SQL does with a current member (and one who
// accepts between the reads and the commit) is executed in
// tests/specs/participant-add-sql.test.ts.
func TestAdd_bug1349_theLinkAddsOnlyWhomTheCommitAdmits(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	oh.RunMain(t, main, signedAdd)

	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "INSERT INTO conversation_participants",
		"INSERT INTO idempotency_log")
	// The ids the link adds, as the guard judged them (the link lists admin,
	// user-2, user-3 over a genesis of admin).
	linkAdmits := oh.LinkAddsOnlyAdmitted(`["user-2","user-3"]`, "g1")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// The record holds the guard three times (applied, its seq, its answer)
	// and the refusal once.
	// MUTATION: the condition dropped from the guard — a link adding a current
	// member commits, and the chain records an admission of someone nobody
	// admitted.
	if strings.Count(record, linkAdmits.SQL) != 4 ||
		!strings.Contains(oh.ArgsOf(ops, "INSERT INTO idempotency_log"), `["user-2","user-3"]`) {
		t.Fatalf("the guard holds the link's adds to the rows it writes: %s", record)
	}
	// MUTATION: the condition dropped from the claim.
	if claim := oh.SQLOf(ops, "INSERT INTO group_state_links"); !strings.Contains(claim, linkAdmits.SQL) {
		t.Fatalf("the claim holds the link's adds to the rows it writes: %s", claim)
	}
	// MUTATION: the refusal unnamed — the client cannot tell it from a block and
	// never signs again.
	if !strings.Contains(record, "'"+oh.LinkAddsCurrentMember+"'") {
		t.Fatalf("a link adding a current member is refused by name: %s", record)
	}
	// MUTATION: the upsert's skip and the link's predicate written twice, and
	// drifting: the one the upsert uses IS the one the link is held to.
	members := oh.SQLOf(ops, "INSERT INTO conversation_participants")
	if !strings.HasSuffix(strings.TrimSpace(members), "WHERE NOT "+oh.CurrentMemberSQL("conversation_participants")) ||
		!strings.Contains(linkAdmits.SQL, oh.CurrentMemberSQL("lp")) {
		t.Fatalf("one predicate for the skip and the link: %s", members)
	}
}

func TestAdd_bug1349_anUnsignedAdmissionIsNotHeldToALink(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = unsignedReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	oh.RunMain(t, main, unsignedAdd)

	// MUTATION: the link's condition applied with no link — an unsigned
	// admission naming a current member and a newcomer invites nobody.
	ops := oh.CommitWith(t, "INSERT INTO conversation_participants", "INSERT INTO idempotency_log")
	for _, op := range ops {
		if strings.Contains(op.SQL, "FROM conversation_participants lp") ||
			strings.Contains(op.SQL, oh.LinkAddsCurrentMember) {
			t.Fatalf("no link, no link condition: %s", op.SQL)
		}
	}
}

func TestAdd_bug1349_refusedInTheCommitWritesAndAnnouncesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = signedReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAutoRefused}

	ack := answeredOnce(t, oh.RunMain(t, main, signedAdd))

	// Decided in the commit, not before it: nothing before the commit reads
	// whether an invitee is a current member for the link (a member who
	// accepted between that read and the commit would pass it).
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM conversation_participants lp") {
			t.Fatalf("the link's adds are judged in the commit only: %s", q.Query)
		}
	}
	if len(oh.Host.Publishes) != 0 || strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("refused for good, nothing announced; got %s", ack)
	}
}
