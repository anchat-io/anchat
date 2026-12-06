//go:build !wasip1

// participant.remove runs once, however often the outbox sends it: one commit holds the departure, the
// member's exceptions ending, every room of the group left, the
// signed link, the event, every copy it owes and its record — guarded on the
// member still being in the group. A request found recorded is answered as it
// was.
//
// RULE FOR THIS FILE: every assertion traces to that contract. The guard, the
// rooms and the audiences are EXECUTED in tests/specs/participant-remove-sql.test.ts.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const selfLeave = `{"conversation_id":"conv-1","target_user_id":"user-1","removed_at":"2026-09-16T10:00:00.000Z"}`

const adminRemoval = `{"conversation_id":"conv-1","admin_user_id":"admin-1","target_user_id":"user-2","removed_at":"2026-09-16T10:00:00.000Z"}`

const leaver = `[{"user_id":"user-1","is_active":1}]`

const admin = `[{"user_id":"admin-1","is_active":1}]`

// The group, owned by someone other than the one leaving.
const memberOfGroup = `[{"conversation_type":"GROUP","created_by":"bob"}]`

// A self-leave carrying its signed group state link.
var (
	user1 = oh.NewTestGroupAccount("user-1", 1)
	bob   = oh.NewTestGroupAccount("bob", 2)

	genesis   = oh.SignTestGroupLink("conv-1", nil, bob, "2026-10-02T09:00:00.000Z", bob, user1)
	leaveLink = oh.SignTestGroupLink("conv-1", &genesis, user1, "2026-10-02T10:00:00.000Z", bob)

	signedLeave = `{"conversation_id":"conv-1","target_user_id":"user-1","removed_at":"2026-10-02T10:00:00.000Z",` +
		`"group_state_link":` + leaveLink.JSON() + `}`
)

func decoded(t *testing.T, raw string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(raw), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

type script struct {
	jwt   string
	reads []string
	batch []string
	tx    []string
}

func (s script) run(t *testing.T, body string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = s.jwt
	oh.Host.QueryResults = s.reads
	oh.Host.BatchResults = s.batch
	oh.Host.TxResults = s.tx
	return oh.RunMain(t, main, body)
}

// leaving: a member's self-leave, every gate passing.
func leaving(tx ...string) script {
	return script{jwt: "wallet-1", reads: []string{leaver, oh.NoRecord, memberOfGroup, oh.NothingOwed}, tx: tx}
}

// signedLeaving: a self-leave whose link finds its position `position`.
func signedLeaving(position string, tx ...string) script {
	return script{jwt: "wallet-1", reads: []string{leaver, oh.NoRecord, memberOfGroup, position, oh.NothingOwed},
		batch: []string{oh.GuardReads(&genesis, bob, user1)}, tx: tx}
}

// What the read of "is the target the group's owner" answers.
const (
	notTheOwner = `[]`
	theOwner    = `[{"owned":1}]`
)

// What the read of the target's role in the governing group answers: a member holds none of OWNER/ADMIN.
const (
	targetMember = `[]`
	targetAdmin  = `[{"role":"ADMIN"}]`
)

func removing(tx ...string) script {
	return script{jwt: "wallet-admin", reads: []string{admin, oh.NoRecord, `[{"role":"ADMIN"}]`, notTheOwner, targetMember, oh.NothingOwed}, tx: tx}
}

func indexOf(ops []oh.TxOp, fragment string) int {
	for i, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			return i
		}
	}
	return -1
}

func TestRemove_isOneCommitOfDepartureRoomsEventCopiesAndRecord(t *testing.T) {
	ack := leaving(oh.TxAuto).run(t, selfLeave)

	// MUTATION: the rooms left after the commit (RemoveMemberFromGroupRooms) —
	// a failure there left the member in every room, still receiving them.
	ops := oh.CommitWith(t, "SET left_at", "INSERT INTO commit_marks",
		"left_at IS NULL AND conversation_id IN (SELECT ref FROM commit_marks", "INSERT INTO events",
		"INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	oh.AssertRowSeqStamped(t, ops, "SET left_at = ?, server_seq", "conversation/conv-1")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("participant.remove", "user-1", oh.RequestKey("conv-1", "remove", "user-1", "2026-09-16T10:00:00.000Z"))) {
		t.Fatalf("the record is the caller's own key for this member and instant; got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("the departure is answered with the seq its record holds; got %s", ack)
	}
	// MUTATION: the wake owed whatever the event did (Write.Event's HomeWakeOp) —
	// a departure that appended nothing (a request's end, a stranger) wakes the
	// group's topic naming the person.
	if !oh.HomeEventWakeOwedWhereAppended(ops, "conversation/conv-1") {
		t.Fatalf("the commit owes the conversation its wake, only where its event was appended; ops were %v", ops)
	}
}

func TestRemove_leavingEndsTheMembersExceptionsInTheSameCommit(t *testing.T) {
	leaving(oh.TxAuto).run(t, selfLeave)

	// MUTATION: the exceptions ended in their own commit, or not at all — a
	// rejoin finds them applying again.
	ops := oh.CommitWith(t, "SET left_at", "DELETE FROM conversation_privacy_exceptions WHERE conversation_id",
		"SET ghost_trail_exempt = 0\n\t\t\t WHERE conversation_id = ? AND user_id")
	for _, frag := range []string{"DELETE FROM conversation_privacy_exceptions WHERE conversation_id",
		"SET ghost_trail_exempt = 0\n\t\t\t WHERE conversation_id = ? AND user_id"} {
		if got := oh.ArgsOf(ops, frag); !strings.HasPrefix(got, "[[conv-1 user-1 ") {
			t.Fatalf("the leaver's own, in this conversation; got %s", got)
		}
	}
}

func TestRemove_anAdminRemovalEndsTheTargetsExceptionsNotTheAdmins(t *testing.T) {
	removing(oh.TxAuto).run(t, adminRemoval)

	ops := oh.CommitWith(t, "SET left_at")
	if got := oh.ArgsOf(ops, "DELETE FROM conversation_privacy_exceptions WHERE conversation_id"); !strings.HasPrefix(got, "[[conv-1 user-2 ") {
		t.Fatalf("only the removed member's exceptions may go; got %s", got)
	}
}

func TestRemove_everyStatementOfTheDepartureWaitsOnTheGuard(t *testing.T) {
	signedLeaving(`[]`, oh.TxAuto).run(t, signedLeave)

	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "SET left_at")
	// MUTATION: the guard's `left_at IS NULL` dropped — a departure of someone
	// already gone is announced again over their return.
	if sql := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(sql, "left_at IS NULL") {
		t.Fatalf("the record decides on the member still being in: %s", sql)
	}
	// MUTATION: w.Applied() dropped from any of them — a refused departure
	// still claims the link (a member signed out who stayed), or ends their
	// exceptions.
	for _, frag := range []string{"INSERT INTO group_state_links", "SET left_at = ?, server_seq",
		"DELETE FROM conversation_privacy_exceptions WHERE conversation_id", "SET ghost_trail_exempt = 0\n\t\t\t WHERE conversation_id = ? AND user_id"} {
		if sql := oh.SQLOf(ops, frag); !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
			t.Fatalf("%q runs only where the departure applied: %s", frag, sql)
		}
	}
	if strings.Contains(strings.ToUpper(oh.SQLOf(ops, "INSERT INTO group_state_links")), "ON CONFLICT") {
		t.Fatalf("a taken position must fail the claim and the whole commit")
	}
	// The claim is the change's first statement: claimTaken names it.
	if indexOf(ops, "INSERT INTO group_state_links") > indexOf(ops, "SET left_at = ?, server_seq") {
		t.Fatalf("the claim comes first in the change")
	}
}

func TestRemove_theCopiesGoWhereTheDepartureMustBeHeard(t *testing.T) {
	leaving(oh.TxAuto).run(t, selfLeave)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed")
	var owed []string
	for _, op := range ops {
		// The conversation's own wake is no copy (oh.HomeWakeOwed).
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && !strings.Contains(op.SQL, "SELECT ?, ?, ?, 'wake'") &&
			!strings.Contains(op.SQL, "SELECT 1 FROM events WHERE topic = ?") {
			owed = append(owed, op.SQL+fmt.Sprint(op.Args))
		}
	}
	all := strings.Join(owed, "\n")
	// MUTATION: the removed-self copy dropped — the member's other devices
	// never drop the conversation.
	self := false
	for _, o := range owed {
		self = self || (!strings.Contains(o, "commit_marks") && strings.Contains(o, "participant.removed-self") &&
			strings.Contains(o, "user/user-1/feed"))
	}
	if !self {
		t.Fatalf("the departed member's own feed is owed its copy: %s", all)
	}
	// MUTATION: AcceptedFeeds, or every row of the group — a pending
	// requester learns the roster; or the remaining members not told (#8).
	if !strings.Contains(all, "requested_by IS NOT NULL") {
		t.Fatalf("every remaining participant's feed, never a pending requester: %s", all)
	}
	// A withdrawn join request is admins-only data. MUTATION: its end
	// not told on the group's admins' topic — it lingers in every admin's inbox,
	// and in one promoted later (#7-class).
	if sql := oh.JoinRequestEventOnAdminsTopic(ops, "join-request.closed"); sql == "" ||
		!strings.Contains(sql, oh.JoinRequestRowSQL("p")) || !strings.Contains(sql, "p.left_at = ?") {
		t.Fatalf("a request's end is owed to the admins' topic, for the row this commit left a request: %v", ops)
	}
	// MUTATION: the admins' own inboxes kept beside it — a second stream.
	if strings.Contains(all, "'/requests'") {
		t.Fatalf("no copy goes to the admins' own request inboxes: %s", all)
	}
	// MUTATION: the members' feeds told of a request's end — a member hears of
	// a request it never held.
	for _, o := range owed {
		if strings.Contains(o, "participant.removed") && !strings.Contains(o, "participant.removed-self") &&
			!strings.Contains(o, "commit_marks") && !strings.Contains(o, ") f WHERE NOT EXISTS (SELECT 1 FROM conversation_participants p") {
			t.Fatalf("the members hear of a member's departure only, never of a request's end: %s", o)
		}
	}
	// MUTATION: a copy without the conversation seq — a membership close the
	// client cannot tell from a replay closes nothing.
	for _, o := range owed {
		// The rooms' own copies stand on each room's axis (oramahost/rooms.go).
		if strings.Contains(o, "participant.removed") && !strings.Contains(o, "commit_marks") &&
			!strings.Contains(o, "'$.server_seq'") {
			t.Fatalf("every departure copy carries the conversation seq: %s", o)
		}
	}
	if strings.Contains(all, "group-state.changed") {
		t.Fatalf("an unsigned departure moves no chain: %s", all)
	}
}

// The group's topic hears of a member's departure, never of a join
// request's end — read on the row as the commit left it.
func TestRemove_bug1218_theGroupsTopicHearsNoRequestsEnd(t *testing.T) {
	leaving(oh.TxAuto).run(t, selfLeave)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	var event string
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO events") && len(op.Args) > 2 && op.Args[2] == "participant.removed" {
			event = op.SQL + fmt.Sprint(op.Args)
		}
	}
	// MUTATION: the event without the request condition — every member's device
	// hears that someone withdrew a request.
	if event == "" || !strings.Contains(event, "NOT EXISTS (SELECT 1 FROM conversation_participants p") ||
		!strings.Contains(event, oh.JoinRequestRowSQL("p")) || !strings.Contains(event, "applied = 1") {
		t.Fatalf("the departure event is appended only for a member's departure: %s", event)
	}
	if bad := oh.EventOnConversation(ops, "join-request.closed"); bad != "" {
		t.Fatalf("a request's end never rides the conversation's topic: %s", bad)
	}
}

func TestRemove_aSignedDepartureTellsEveryoneTheChainMovedOnce(t *testing.T) {
	signedLeaving(`[]`, oh.TxAuto).run(t, signedLeave)

	ops := oh.CommitWith(t, "INSERT INTO group_state_links")
	var chain []string
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && strings.Contains(fmt.Sprint(op.Args), "group-state.changed") {
			chain = append(chain, op.SQL+fmt.Sprint(op.Args))
		}
	}
	// MUTATION: either announcement dropped — the members, or the leaver's own
	// devices, never pull the head without the leaver.
	if len(chain) != 2 || !strings.Contains(chain[0]+chain[1], "user/user-1/feed") ||
		!strings.Contains(chain[0]+chain[1], "acceptance_status") {
		t.Fatalf("the members and the leaver are each owed the chain once; got %v", chain)
	}
	if !strings.Contains(chain[0]+chain[1], fmt.Sprint(leaveLink.Fields.Seq)) {
		t.Fatalf("at the link's own position; got %v", chain)
	}
}

func TestRemove_aMemberGoneAlreadyIsAnsweredDoneWithNoEvent(t *testing.T) {
	ack := leaving(oh.TxAutoRefused).run(t, selfLeave)

	// MUTATION: the refusal a CONFLICT — the outbox signs the departure again,
	// and again, for a member who is out.
	if !strings.Contains(ack, `"ok":true`) || strings.Contains(ack, "server_seq") {
		t.Fatalf("left another way: done, with no seq; got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is woken for a departure that changed nothing; got %v", oh.Host.Publishes)
	}
}

func TestRemove_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	// The admin is no admin any more: a role read would refuse the retry.
	ack := script{jwt: "wallet-admin", reads: []string{admin,
		oh.RecordedRow(t, decoded(t, adminRemoval).digested(), true, 4, `{"result":{"server_seq":4}}`),
		oh.NothingOwed, `[]`}}.run(t, adminRemoval)

	// MUTATION: BeginWrite moved below the admin gate — a departure that
	// landed is refused, and the client puts back a member who is out.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestRemove_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	other := decoded(t, adminRemoval).digested()
	other.AdminUserID = "admin-2"
	ack := script{jwt: "wallet-admin", reads: []string{admin,
		oh.RecordedRow(t, other, true, 4, `{"result":{"server_seq":4}}`)}}.run(t, adminRemoval)

	// MUTATION: the digest not compared — another request is answered as done.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing; got %s", ack)
	}
}

func TestRemove_aRecordThatCouldNotBeReadIsRetryableAndWritesNothing(t *testing.T) {
	ack := script{jwt: "wallet-1", reads: []string{leaver}}.run(t, selfLeave)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-tell is retryable and writes nothing; got %s", ack)
	}
}

func TestRemove_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	ack := leaving().run(t, selfLeave)

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed leave is retryable and announces nothing; got %s publishes %v", ack, oh.Host.Publishes)
	}
}

func TestSignedLeave_aTakenPositionChangesNothing(t *testing.T) {
	for name, holder := range map[string]string{
		"another's link": `[{"author_user_id":"bob","author_sig":"other"}]`,
		// A link is ours only by author AND signature.
		"our signature, another author": `[{"author_user_id":"bob","author_sig":"` + leaveLink.Link.AuthorSig + `"}]`,
	} {
		ack := signedLeaving(holder, oh.TxAuto).run(t, signedLeave)

		// MUTATION: the position read removed — the commit is sent for a
		// position another link holds.
		if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.LinkPositionTaken) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: a lost position is refused by name and writes nothing; ack %s, tx %v", name, ack, oh.Host.TxOps)
		}
	}
}

func TestSignedLeave_aPositionTakenAtTheCommitIsTheSameRefusal(t *testing.T) {
	signedLeaving(`[]`, oh.TxAuto).run(t, signedLeave)
	at := indexOf(oh.CommitWith(t, "INSERT INTO group_state_links"), "INSERT INTO group_state_links")
	results := make([]map[string]interface{}, at+1)
	for i := range results {
		results[i] = map[string]interface{}{"kind": "exec"}
	}
	results[at] = map[string]interface{}{"kind": "exec", "error": "constraint failed", "code": "CONSTRAINT_VIOLATION"}
	failed, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": at, "results": results})

	ack := signedLeaving(`[]`, string(failed)).run(t, signedLeave)

	// MUTATION: claimTaken nil — a lost race is the builder's bare
	// `taken`, and the client cannot tell it is its link that lost.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.LinkPositionTaken) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a claim lost in the commit is a lost position, and wakes nobody; got %s", ack)
	}
}

func TestSignedLeave_ourOwnLinkGoesToTheCommitUnjudged(t *testing.T) {
	ours := `[{"author_user_id":"user-1","author_sig":"` + leaveLink.Link.AuthorSig + `"}]`
	ack := script{jwt: "wallet-1", reads: []string{leaver, oh.NoRecord, memberOfGroup, ours, oh.NothingOwed},
		tx: []string{oh.TxAuto}}.run(t, signedLeave)

	// MUTATION: ours answered CONFLICT before the commit — a run that raced
	// one of the same request is refused, the client signs again, and the
	// departure that landed is answered request_key_reused for good.
	oh.CommitWith(t, "INSERT INTO group_state_links", "SET left_at")
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("the commit decides; got %s", ack)
	}
}

func TestSignedLeave_aReadThatFailedIsRetryableNeverARefusal(t *testing.T) {
	ack := signedLeaving(``).run(t, signedLeave)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-tell must be retryable; got %s", ack)
	}
}

func TestSignedLeave_onlyASelfLeaveCarriesALink(t *testing.T) {
	ack := script{jwt: "wallet-admin", reads: []string{admin}}.run(t,
		`{"conversation_id":"conv-1","admin_user_id":"admin-1","target_user_id":"user-2","removed_at":"t",`+
			`"group_state_link":{"seq":4,"link_blob":"b","author_sig":"s","created_at":"t"}}`)

	if !strings.Contains(ack, `"VALIDATION_FAILED"`) {
		t.Fatalf("an admin's removal is signed as a publish, not carried; got %s", ack)
	}
}

func TestSignedLeave_aLinkNoMemberAcceptsLeavesNothingWritten(t *testing.T) {
	// Refused before the commit. The client sends the leave again
	// without the link, so the member is never held in the group.
	s := signedLeaving(`[]`, oh.TxAuto)
	s.batch = []string{oh.GuardReads(nil, bob, user1)} // nothing at seq 0
	ack := s.run(t, signedLeave)

	// MUTATION: the link's guard skipped for a free position.
	if !strings.Contains(ack, `"`+oh.ChainLinkRefused+`"`) || !strings.Contains(ack, oh.LinkRefusedNotNext) {
		t.Fatalf("a link no member accepts is refused, with its reason; got %s", ack)
	}
	if len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("nothing is written; transactions were %v", oh.Host.TxOps)
	}
}

// An owner's self-leave left a group nobody could delete, transfer
// or administer again.
func TestRemove_theOwnerCannotLeaveAsAMember(t *testing.T) {
	ack := script{jwt: "wallet-1", reads: []string{leaver, oh.NoRecord,
		`[{"conversation_type":"GROUP","created_by":"user-1"}]`}, tx: []string{oh.TxAuto}}.run(t, selfLeave)

	// MUTATION: RefuseOwnerLeave removed.
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, oh.OwnerMustTransferOrDelete) ||
		strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("an owner hands the group over or deletes it, said by name, for good; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing may be written; transactions %v", oh.Host.TxOps)
	}
}

func TestRemove_anOwnerOfARoomIsNotHeld(t *testing.T) {
	for _, conv := range []string{
		`[{"conversation_type":"CHANNEL","created_by":"user-1"}]`,
		`[]`,
	} {
		ack := script{jwt: "wallet-1", reads: []string{leaver, oh.NoRecord, conv, oh.NothingOwed},
			tx: []string{oh.TxAuto}}.run(t, selfLeave)

		if !strings.Contains(ack, `"ok":true`) {
			t.Fatalf("%s: only a group's owner is held; got %s", conv, ack)
		}
	}
}

func TestRemove_aConversationItCouldNotReadIsNotAGuess(t *testing.T) {
	ack := script{jwt: "wallet-1", reads: []string{leaver, oh.NoRecord, ``}}.run(t, selfLeave)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-read is neither allowed nor refused; got %s", ack)
	}
}

func TestRemove_onlyAnAdminRemovesOthers(t *testing.T) {
	ack := script{jwt: "wallet-admin", reads: []string{admin, oh.NoRecord, `[]`}, tx: []string{oh.TxAuto}}.run(t, adminRemoval)

	// MUTATION: the admin gate removed — any member removes any other.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a member who is no admin removes nobody; got %s", ack)
	}
}

func TestRemove_anOwnerStillRemovesOthers(t *testing.T) {
	script{jwt: "wallet-admin", reads: []string{admin, oh.NoRecord, `[{"role":"OWNER"}]`, notTheOwner, targetMember, oh.NothingOwed},
		tx: []string{oh.TxAuto}}.run(t, adminRemoval)

	oh.CommitWith(t, "SET left_at")
}

// An ADMIN who left (or was removed) and was invited again came back
// ADMIN, past the paid-tier rule participant-promote holds. A departure ends
// the role with the membership; the group's owner, by created_by, keeps theirs.
// The statement is executed in tests/specs/participant-remove-sql.test.ts and
// tests/specs/participant-role-return.test.ts.
const roleEndsWithTheDeparture = "role = " + oh.RoleOnReturnSQL

func TestRemove_bug916_aSelfLeaveEndsTheRoleOnTheRowItLeaves(t *testing.T) {
	leaving(oh.TxAuto).run(t, selfLeave)

	// MUTATION: the role left out of the departure — an admin who leaves is an
	// admin again on a re-invite.
	ops := oh.CommitWith(t, "SET left_at")
	i := indexOf(ops, "SET left_at = ?, server_seq")
	if i < 0 || !strings.Contains(ops[i].SQL, roleEndsWithTheDeparture) {
		t.Fatalf("the statement that sets left_at ends the role: %v", ops)
	}
}

func TestRemove_bug916_anAdminsRemovalEndsTheTargetsRoleOnTheRowItLeaves(t *testing.T) {
	removing(oh.TxAuto).run(t, adminRemoval)

	ops := oh.CommitWith(t, "SET left_at")
	i := indexOf(ops, "SET left_at = ?, server_seq")
	if i < 0 || !strings.Contains(ops[i].SQL, roleEndsWithTheDeparture) {
		t.Fatalf("the statement that sets left_at ends the role: %v", ops)
	}
}

// No admin removes the group's OWNER. The client use case
// refuses (CANNOT_REMOVE_OWNER), so a crafted or out-of-date client was the only
// way to do it, and the server accepted. The owner is conversations.created_by
// of a GROUP (oh.RoleOnReturnSQL's authority), never the role string on a row.
func TestRemove_bug916_noAdminRemovesTheGroupsOwner(t *testing.T) {
	for name, role := range map[string]string{"an admin": `[{"role":"ADMIN"}]`, "another owner": `[{"role":"OWNER"}]`} {
		ack := script{jwt: "wallet-admin", reads: []string{admin, oh.NoRecord, role, theOwner, oh.NothingOwed},
			tx: []string{oh.TxAuto}}.run(t, adminRemoval)

		// MUTATION: oh.RefuseOwnerRemoval dropped from the function.
		if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || !strings.Contains(ack, oh.OwnerNotRemovable) ||
			strings.Contains(ack, `"retryable":true`) {
			t.Fatalf("%s: the owner is not removed by anyone, said by name, for good; got %s", name, ack)
		}
		if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
			t.Fatalf("%s: nothing may be written or woken; tx %v publishes %v", name, oh.Host.TxOps, oh.Host.Publishes)
		}
	}
}

func TestRemove_bug916_theOwnerIsReadFromCreatedByOfTheGroupOrOfTheRoomsParent(t *testing.T) {
	removing(oh.TxAuto).run(t, adminRemoval)

	// MUTATION: the owner read from the role string of the participant row
	// (stale after an eviction), or without the room's parent group — an admin
	// removes the owner from a room, the one place the group's rule was not read.
	var sql string
	var args string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "created_by = ?") && strings.Contains(q.Query, "conversation_type = 'GROUP'") {
			sql, args = q.Query, q.Args
		}
	}
	if sql == "" {
		t.Fatalf("the owner is read from conversations.created_by of a GROUP; queries were %v", oh.Host.Queries)
	}
	if !strings.Contains(sql, "SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?") {
		t.Fatalf("a room's owner is its parent group's: %s", sql)
	}
	if strings.Contains(sql, "conversation_participants") {
		t.Fatalf("the role string on a row is not the owner: %s", sql)
	}
	if args != `["user-2","conv-1","conv-1"]` {
		t.Fatalf("asked of the TARGET, in this conversation; got %s", args)
	}
}

func TestRemove_bug916_anAdminStillRemovesAMemberAndAnOwnerAnAdmin(t *testing.T) {
	// The target is no group's owner: an admin removes a member...
	removing(oh.TxAuto).run(t, adminRemoval)
	oh.CommitWith(t, "SET left_at")

	// ...and the owner removes an admin.
	script{jwt: "wallet-admin", reads: []string{admin, oh.NoRecord, `[{"role":"OWNER"}]`, notTheOwner, targetAdmin, oh.NothingOwed},
		tx: []string{oh.TxAuto}}.run(t, adminRemoval)
	oh.CommitWith(t, "SET left_at")
}

func TestRemove_bug916_theOwnerReadIsOnlyAskedOfAnAdminsRemovalOfSomeoneElse(t *testing.T) {
	// A self-leave has its own rule (RefuseOwnerLeave): one read of the
	// conversation, not two.
	leaving(oh.TxAuto).run(t, selfLeave)
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "conversation_id IN (") && strings.Contains(q.Query, "created_by = ?") {
			t.Fatalf("a self-leave does not ask whether someone else's removal is the owner's: %s", q.Query)
		}
	}
}

func TestRemove_bug916_aFailedReadOfTheOwnerIsRetryableNeverARefusalNorAPass(t *testing.T) {
	ack := script{jwt: "wallet-admin", reads: []string{admin, oh.NoRecord, `[{"role":"ADMIN"}]`, ``},
		tx: []string{oh.TxAuto}}.run(t, adminRemoval)

	// MUTATION: the failed read taken as "not the owner" — the owner removed
	// by an admin whenever the read fails.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) ||
		strings.Contains(ack, oh.OwnerNotRemovable) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-read is neither allowed nor refused; got %s", ack)
	}
}

func TestRemove_bug916_aRemovalThatLandedIsAnsweredAsItWasEvenOfAnOwnerSince(t *testing.T) {
	// The owner gate sits after BeginWrite: a removal made while the
	// target was not the owner, sent again after a hand-over made them one, is
	// answered as it was — and reads nothing more.
	ack := script{jwt: "wallet-admin", reads: []string{admin,
		oh.RecordedRow(t, decoded(t, adminRemoval).digested(), true, 4, `{"result":{"server_seq":4}}`),
		oh.NothingOwed, `[]`}}.run(t, adminRemoval)

	// MUTATION: the owner gate moved above BeginWrite.
	if !strings.Contains(ack, `"deduped":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
}

// The read before the commit can be overtaken by a hand-over
// (conversation.transfer-owner), so the commit asks again in its guard — every
// statement of the removal waits on it — and a miss it causes is the refusal.
// The statements are EXECUTED in tests/specs/participant-remove-sql.test.ts
// ("the owner is asked again in the commit").
func TestRemove_bug916_theCommitGuardsAgainstTheTargetBeingTheOwner(t *testing.T) {
	removing(oh.TxAuto).run(t, adminRemoval)

	ops := oh.CommitWith(t, "SET left_at")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the owner clause dropped from the guard — a hand-over landing
	// between the read and the commit lets the removal commit.
	if !strings.Contains(record, "NOT EXISTS (SELECT 1 FROM conversations") ||
		!strings.Contains(record, "created_by = ?") {
		t.Fatalf("the guard asks whether the target is the owner: %s", record)
	}
	// MUTATION: the miss answered 'done' — the client reads the owner as removed.
	if !strings.Contains(record, oh.OwnerNotRemovable) || !strings.Contains(record, "AUTH_FORBIDDEN") {
		t.Fatalf("a miss it causes is the owner refusal: %s", record)
	}
	args := oh.ArgsOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the guard asks about the caller — the member fact, then the
	// owner fact's (target, conversation, conversation).
	if !strings.Contains(args, "conv-1 user-2 user-2 conv-1 conv-1") {
		t.Fatalf("the guard asks of the TARGET, in this conversation; got %s", args)
	}
	// MUTATION: the refusal built for another user — the miss is answered 'done'
	// (the early read's refusal, asked of the target, then the answer otherwise).
	if !strings.Contains(args, `user-2 conv-1 conv-1 {"result":{}}`) {
		t.Fatalf("the refusal asks of the TARGET; got %s", args)
	}
	// MUTATION: w.Applied() dropped from the removal — a refused removal still
	// removes.
	if sql := oh.SQLOf(ops, "SET left_at = ?, server_seq"); !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatalf("the removal runs only where the guard held: %s", sql)
	}
}

func TestRemove_bug916_aSelfLeaveCarriesNoOwnerFactInItsGuard(t *testing.T) {
	leaving(oh.TxAuto).run(t, selfLeave)

	// The owner's own leave is RefuseOwnerLeave's; a guard that asked about the
	// leaver would refuse a member's leave with the removal's reason.
	record := oh.SQLOf(oh.CommitWith(t, "SET left_at"), "INSERT INTO idempotency_log")
	if strings.Contains(record, oh.OwnerNotRemovable) || strings.Contains(record, "FROM conversations") {
		t.Fatalf("a self-leave's guard is the member being in the group: %s", record)
	}
}

// An admin is removed by the owner alone — as an admin is
// demoted and banned by the owner alone. Another admin's removal of one is
// refused by name, and nothing is written.
func TestRemove_b3_anAdminDoesNotRemoveAnotherAdmin(t *testing.T) {
	ack := script{jwt: "wallet-admin", reads: []string{admin, oh.NoRecord, `[{"role":"ADMIN"}]`, notTheOwner, targetAdmin},
		tx: []string{oh.TxAuto}}.run(t, adminRemoval)

	// MUTATION: the target's role not asked — any admin strips any other.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || !strings.Contains(ack, oh.ReasonOnlyOwnerRemovesAdmin) ||
		len(oh.Host.TxOps) != 0 {
		t.Fatalf("an admin removes no admin; got %s", ack)
	}
}

// The caller's right is asked again in the commit — a
// demotion of the caller, or a promotion of the target, landing after the
// reads removes nobody — and each miss is told by its own name. Executed in
// tests/specs/participant-remove-sql.test.ts.
func TestRemove_b6_theCallersRightIsInTheCommitsGuard(t *testing.T) {
	removing(oh.TxAuto).run(t, adminRemoval)

	ops := oh.CommitWith(t, "SET left_at")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the authority left out of the guard — the read is the only gate.
	if guard := oh.GuardOf(ops); !strings.Contains(guard, "gr.role IN ('OWNER', 'ADMIN')") || !strings.Contains(guard, "gr.role = 'ADMIN'") {
		t.Fatalf("the guard asks the caller's role and the target's: %s", record)
	}
	for _, reason := range []string{oh.ReasonNotAnAdmin, oh.ReasonOnlyOwnerRemovesAdmin, oh.OwnerNotRemovable} {
		if !strings.Contains(record, reason) {
			t.Fatalf("a miss is refused by name (%s): %s", reason, record)
		}
	}
	if args := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(args, "admin-1 conv-1 conv-1 user-2 conv-1 conv-1 admin-1 conv-1 conv-1") {
		t.Fatalf("the authority asks of the caller, the target, the caller; got %s", args)
	}
}

// A departed admin carries no group avatar's charge — moved to the
// owner in the departure's commit (oh.RemoveMember, shared with group-ban).
// Executed in tests/specs/participant-remove-sql.test.ts.
func TestRemove_m4_theLeaversAvatarChargeMovesInTheCommit(t *testing.T) {
	leaving(oh.TxAuto).run(t, selfLeave)

	ops := oh.CommitWith(t, "SET left_at")
	left, charge := -1, -1
	for i, op := range ops {
		if left < 0 && strings.Contains(op.SQL, "SET left_at") {
			left = i
		}
		if strings.Contains(op.SQL, "SET charged_to = (SELECT c.created_by") {
			charge = i
		}
	}
	// MUTATION: the move dropped from RemoveMember, or placed before the leave.
	if charge < 0 || charge < left {
		t.Fatalf("the charge moves after the leave, in the commit: left %d, charge %d", left, charge)
	}
	if got := oh.ArgsOf(ops, "SET charged_to = (SELECT c.created_by"); !strings.HasPrefix(got, "[[conversation:conv-1 ") {
		t.Fatalf("this group's rows alone; got %s", got)
	}
}
