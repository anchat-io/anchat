//go:build !wasip1

// join-request.approve runs once, however often the outbox sends it: one commit holds the approval, its
// signed link, the member in every room, the events, every copy
// it owes and its record; it applies only to a join request still pending;
// a lost link position is told apart from nothing to approve; a request found
// recorded is answered as it was.
//
// RULE FOR THIS FILE: every assertion traces to that contract. What the SQL
// does is executed in tests/specs/join-request-approve-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	admin = oh.NewTestGroupAccount("admin-1", 1)
	user2 = oh.NewTestGroupAccount("user-2", 2)

	genesis      = oh.SignTestGroupLink("g1", nil, admin, "2026-10-04T09:00:00.000Z", admin)
	approvalLink = oh.SignTestGroupLink("g1", &genesis, admin, "2026-10-04T10:00:00.000Z", admin, user2)

	signedApprove = `{"conversation_id":"g1","participant_id":"p-2","requester_user_id":"user-2",` +
		`"nonce":"n-1","approved_at":"2026-10-04T10:00:00.000Z","group_state_link":` + approvalLink.JSON() + `}`

	unsignedApprove = `{"conversation_id":"g1","participant_id":"p-2","requester_user_id":"user-2",` +
		`"nonce":"n-1","approved_at":"2026-10-04T10:00:00.000Z"}`

	ours = `[{"author_user_id":"admin-1","author_sig":"` + approvalLink.Link.AuthorSig + `"}]`
)

const (
	finished = `[{"user_id":"admin-1","is_active":1}]`
	isAdmin  = `[{"role":"ADMIN"}]`
	isGroup  = `[{"conversation_type":"GROUP"}]`
	// The group's creator and their tier: no NFT, no subscription — FREE
	// (an approval takes a seat under the creator's plan).
	owner  = `{"rows":[{"created_by":"admin-1"}]}`
	noTier = `{"rows":[]}`
)

// The reads of a signed approval up to its commit: the caller, the record, the
// admin role, the creator and their tier, the link's conversation type and
// position. The guard's batch
// read rides BatchResults.
func approveReads(position string) []string {
	return []string{finished, oh.NoRecord, isAdmin, owner, noTier, noTier, isGroup, position}
}

func guardReads() []string { return []string{oh.GuardReads(&genesis, admin, user2)} }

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

// The first change statement of a signed approval: two seq statements, the
// record, the rooms' three marks.
const firstChange = 6

func TestApprove_isOneCommitWithItsLinkRoomsCopiesAndRecord(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = approveReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	// MUTATION: the rooms, the snapshot or the link's announcement run after the
	// commit — a member in the group and not its rooms, or the chain moved and
	// nobody told, when a run stops half-way.
	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "SET acceptance_status = 'ACCEPTED'",
		"INSERT INTO commit_marks", "SELECT m.ref || ':' || ?", "INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	claim, approve := index(ops, "INSERT INTO group_state_links"), index(ops, "SET acceptance_status = 'ACCEPTED'")
	// MUTATION: the claim after the member — a taken position would fail the
	// commit only after the member was written.
	if claim != firstChange || approve != firstChange+1 {
		t.Fatalf("the link is the first change, the member the next: claim %d approve %d", claim, approve)
	}
	// MUTATION: the claim not held back by the guard — an approval of nothing
	// leaves its link behind.
	if !strings.Contains(ops[claim].SQL, "applied = 1") || !strings.Contains(ops[approve].SQL, "applied = 1") {
		t.Fatalf("the link and the member are written only where the guard held: %v", ops)
	}
	// MUTATION: the key without the requester or the group — a nonce sent
	// again naming another person is answered as this approval.
	key := oh.RecordKey("join-request.approve", "admin-1", oh.RequestKey("p-2", "approve", "n-1", "g1", "user-2",
		"2026-10-04T10:00:00.000Z"))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, key) {
		t.Fatalf("the record is keyed on every field the approval acts on, got %s", got)
	}
	owed := oh.ArgsOf(ops, "INSERT INTO fanout_owed")
	for _, want := range []string{"join-request.approved-self", "conversation.updated",
		"join-request.approved", "group-state.changed", "room.created"} {
		// MUTATION: each copy dropped in turn.
		if !strings.Contains(owed, want) {
			t.Fatalf("the approval owes %s; got %s", want, owed)
		}
	}
	// MUTATION: the profile event back (it once carried a plaintext profile to
	// every member's feed): the server holds no profile to send.
	if strings.Contains(owed, "member.profile") || strings.Contains(owed, "user_profiles") {
		t.Fatalf("the approval sends no profile; got %s", owed)
	}
	oh.AssertRowSeqStamped(t, ops, "SET acceptance_status = 'ACCEPTED'", "conversation/g1")
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("the approval is answered at the seq its record holds, got %s", ack)
	}
	// MUTATION: the conversation's wake published directly after the commit —
	// lost on a failure there, never sent again by a retry or the sweep.
	if !oh.HomeWakeOwed(ops, "conversation/g1") {
		t.Fatalf("the commit owes the conversation its wake; got %v", ops)
	}
}

// The request's close rides the group's admins' topic, where every
// owner and admin reads the requests — one promoted later replays it — while the
// membership stays the group topic's event, which members must hear.
func TestApprove_bug1218_theCloseRidesTheAdminsTopicTheMembershipTheGroups(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = approveReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{oh.TxAuto}
	answeredOnce(t, oh.RunMain(t, main, signedApprove))

	ops := oh.CommitWith(t, "SET acceptance_status = 'ACCEPTED'", "INSERT INTO idempotency_log")
	// MUTATION: the admins' topic copy dropped — an admin promoted later replays
	// the request and never its close.
	if sql := oh.JoinRequestEventOnAdminsTopic(ops, "join-request.approved"); sql == "" ||
		!strings.Contains(sql, "applied = 1") {
		t.Fatalf("the close is owed to the group's admins' topic where the approval applied; got %v", ops)
	}
	// MUTATION: the per-admin inbox copies kept — a second stream, to the admins
	// of this moment only.
	if oh.SQLOf(ops, "a.role IN ('OWNER', 'ADMIN')") != "" {
		t.Fatal("no copy goes to the admins of this moment's own inboxes")
	}
	// MUTATION: the membership taken off the group's topic — members never learn
	// the new member.
	if oh.EventOnConversation(ops, "join-request.approved") == "" {
		t.Fatal("the new member is announced on the group's topic")
	}
}

func TestApprove_theGuardIsACurrentPendingJoinRequest(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isAdmin, owner, noTier, noTier}
	oh.Host.TxResults = []string{oh.TxAuto}

	oh.RunMain(t, main, unsignedApprove)

	rec := oh.SQLOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log")
	// MUTATION: requested_by dropped — an admin "approves" a pending
	// INVITATION and puts a person into a group they never agreed to join.
	// MUTATION: left_at dropped — a withdrawn request is approved, and its
	// requester mirrored into the rooms.
	for _, want := range []string{"acceptance_status = 'PENDING'", "requested_by = user_id", "left_at IS NULL"} {
		if !strings.Contains(rec, want) {
			t.Fatalf("the guard holds %q: %s", want, rec)
		}
	}
	// An approval with no link claims nothing and announces no chain.
	if oh.Executed("INSERT INTO group_state_links") || strings.Contains(fmtTx(), "group-state.changed") {
		t.Fatal("an unsigned approval writes no link")
	}
}

func TestApprove_nothingPendingIsRefusedAndIsNotALostPosition(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = approveReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	// MUTATION: the refusal answered chain_position_taken — the client signs an
	// approval of nothing again and again.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "not_pending") ||
		strings.Contains(ack, oh.LinkPositionTaken) {
		t.Fatalf("nothing pending is its own refusal; got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("a refused approval wakes nobody; got %v", oh.Host.Publishes)
	}
}

func TestApprove_aPositionTakenBeforeTheCommitIsNamedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = approveReads(`[{"author_user_id":"bob","author_sig":"other"}]`)

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	if !strings.Contains(ack, oh.LinkPositionTaken) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a lost position is named, for the client to sign again, and nothing written; got %s", ack)
	}
}

func TestApprove_aPositionTakenAtTheCommitIsNamed(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = approveReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{failedAt(firstChange)}

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	// MUTATION: Taken removed — a race lost between the read and the commit
	// answers CONFLICT `taken`, which the client does not sign again: the
	// approval fails for good.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.LinkPositionTaken) {
		t.Fatalf("a lost race is named, for the client to sign again; got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatal("nothing announced")
	}
}

func TestApprove_aConstraintElsewhereInTheChangeIsNotALostPosition(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = approveReads(`[]`)
	oh.Host.BatchResults = guardReads()
	// The rooms' insert: a room row id another row holds.
	oh.Host.TxResults = []string{failedAt(firstChange + 2)}

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	// MUTATION: Taken answering every index — the client signs again a link
	// that never lost its position, forever.
	if !strings.Contains(ack, `"taken"`) || strings.Contains(ack, oh.LinkPositionTaken) {
		t.Fatalf("only the claim is a lost position; got %s", ack)
	}
}

func TestApprove_theCallersLinkHeldByAnOverlappingSendIsAnsweredFromItsRecord(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = append(approveReads(ours),
		oh.RecordedRow(t, decoded(t, signedApprove).digested(), true, 5, `{"result":{"server_seq":5}}`), oh.NothingOwed)

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	// MUTATION: the record not read again — the overlapping send is answered
	// chain_position_taken, and the client signs again an approval that landed.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":5`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("answered as the send that committed, nothing written; got %s", ack)
	}
}

func TestApprove_theCallersLinkHeldByAnotherChangeIsALostPosition(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = append(approveReads(ours), oh.NoRecord)

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	// MUTATION: Ours taken for this approval — announced and mirrored into the
	// rooms with no commit of its own.
	if !strings.Contains(ack, oh.LinkPositionTaken) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a position this approval does not hold is lost; got %s", ack)
	}
}

func TestApprove_aRequestMadeAlreadyIsAnsweredAsItWasEvenByAnAdminNoMore(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	// No admin read scripted: the replay is answered before the gate.
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, signedApprove).digested(), true, 4, `{"result":{"server_seq":4}}`), oh.NothingOwed}

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	// MUTATION: BeginWrite's answer ignored, or after the admin gate.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was and writes nothing; got %s", ack)
	}
}

func TestApprove_aSendWithAnotherLinkOrNoneIsTheSameRequest(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	// The approval committed unsigned; the outbox signs the next send.
	unsigned := decoded(t, signedApprove)
	unsigned.GroupStateLink = nil
	oh.Host.QueryResults = []string{finished, oh.RecordedRow(t, unsigned.digested(), true, 4, `{"result":{"server_seq":4}}`),
		oh.NothingOwed}

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	// MUTATION: the link digested — an approval that landed is refused
	// request_key_reused because its next send was signed, and the outbox marks it FAILED.
	if !strings.Contains(ack, `"deduped":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("answered as the approval that landed, writing nothing; got %s", ack)
	}
}

func TestApprove_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished}

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	// MUTATION: BeginWrite's answer ignored (`if done` removed) — the write
	// runs on past a record it could not read.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("refused retryably, nothing written; got %s", ack)
	}
}

func TestApprove_onlyAnAdminApproves(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, `[]`}

	ack := answeredOnce(t, oh.RunMain(t, main, signedApprove))

	// MUTATION: the admin gate removed — anyone admits anyone.
	if !strings.Contains(ack, "AUTH_FORBIDDEN") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a non-admin is refused and writes nothing; got %s", ack)
	}
}

func fmtTx() string { return strings.Join(oh.Host.TxOps, "\n") }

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

// The approver's right and a free seat are terms of the
// commit's guard, each refused by name; the commit's SQL is executed in
// tests/specs/join-request-approve-sql.test.ts. Old code: the role was read
// before the commit only, and no member cap was checked at all — a Free
// group's owner approved past five.
func TestApprove_b4b6_theApproversRightAndASeatAreInTheGuard(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isAdmin, owner, noTier, noTier}
	oh.Host.TxResults = []string{oh.TxAuto}

	oh.RunMain(t, main, unsignedApprove)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	guard := oh.GuardOf(ops)
	for _, want := range []string{"gr.role IN ('OWNER', 'ADMIN')", "acceptance_status = 'ACCEPTED')\n\t        + (1)"} {
		if !strings.Contains(guard, want) {
			t.Fatalf("the guard holds %q: %s", want, guard)
		}
	}
	for _, want := range []string{"'" + oh.ReasonGroupFull + "'", "'" + oh.ReasonNotAnAdmin + "'"} {
		if !strings.Contains(record, want) {
			t.Fatalf("the refusal names %q: %s", want, record)
		}
	}
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO idempotency_log"), "not_pending") {
		t.Fatalf("a request no longer pending keeps its own refusal")
	}
}

// The approval's link adds only whom its commit admits — the
// requester's pending request is the one row it writes, so the link adds nobody
// who is a current, accepted member. One predicate with participant-add
// (oh.LinkAddsOnlyAdmitted), in the guard and in the claim; a request no longer
// pending is named first. Executed in tests/specs/join-request-approve-sql.test.ts.
func TestApprove_bug1349_theLinkAddsOnlyWhomTheCommitAdmits(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = approveReads(`[]`)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{oh.TxAuto}

	oh.RunMain(t, main, signedApprove)

	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "INSERT INTO idempotency_log")
	linkAdmits := oh.LinkAddsOnlyAdmitted(`["user-2"]`, "g1")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// The record holds the guard three times and the refusal once.
	// MUTATION: dropped from the guard, or from the claim.
	if strings.Count(record, linkAdmits.SQL) != 4 {
		t.Fatalf("the guard holds the link's adds: %s", record)
	}
	if claim := oh.SQLOf(ops, "INSERT INTO group_state_links"); !strings.Contains(claim, linkAdmits.SQL) {
		t.Fatalf("the claim holds the link's adds: %s", claim)
	}
	// MUTATION: the link's refusal ahead of not_pending — an approval of a
	// request approved already by another admin is signed again, for nothing.
	np, la := strings.Index(record, "'not_pending'"), strings.Index(record, "'"+oh.LinkAddsCurrentMember+"'")
	if np < 0 || la < 0 || np > la {
		t.Fatalf("not_pending is named before the link's refusal: %s", record)
	}
}

func TestApprove_bug1349_anUnsignedApprovalIsNotHeldToALink(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-admin"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, isAdmin, owner, noTier, noTier}
	oh.Host.TxResults = []string{oh.TxAuto}

	oh.RunMain(t, main, unsignedApprove)

	if rec := oh.SQLOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log"); strings.Contains(rec, oh.LinkAddsCurrentMember) {
		t.Fatalf("no link, no link condition: %s", rec)
	}
}
