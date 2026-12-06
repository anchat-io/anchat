//go:build !wasip1

// conversation.transfer-owner runs once, however often the outbox sends it:
// one commit holds the hand-over,
// the old owner's exceptions ending and their rooms left, the signed
// link, the event, every member's copy and the record — guarded on the caller
// still owning the group. A request found recorded is answered as it was.
//
// RULE FOR THIS FILE: every assertion traces to that contract. The guard, the
// hand-over and the rooms are EXECUTED in
// tests/specs/conversation-transfer-owner-sql.test.ts.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// unsignedTransfer: a transfer without its hand-over link, refused.
const unsignedTransfer = `{"conversation_id":"conv-1","new_owner_user_id":"user-2","nonce":"n-1"}`

const ownedGroup = `[{"conversation_type":"GROUP","created_by":"user-1","deleted":0}]`

// members: everyone in the group before the hand-over (GroupAudienceFor).
const members = `[{"user_id":"user-1"},{"user_id":"user-2"},{"user_id":"user-3"}]`

var (
	owner     = oh.NewTestGroupAccount("user-1", 1)
	successor = oh.NewTestGroupAccount("user-2", 2)

	// The head the hand-over extends: the owner, and the successor an admin.
	genesis = oh.SignTestGroupLink("conv-1", nil, owner, "2026-10-02T09:00:00.000Z", owner, successor.As(oh.RoleAdmin))
	// The hand-over: the owner drops itself and crowns the successor.
	handover = oh.SignTestGroupLink("conv-1", &genesis, owner, "2026-10-02T10:00:00.000Z", successor.As(oh.RoleOwner))

	transfer = withLink(handover)
)

func withLink(l oh.TestGroupLink) string {
	return `{"conversation_id":"conv-1","new_owner_user_id":"user-2","nonce":"n-1","group_state_link":` + l.JSON() + `}`
}

// linkRead: the carried link's group read, before its position.
const linkRead = `[{"conversation_type":"GROUP"}]`

func decoded(t *testing.T, raw string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(raw), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

type script struct {
	reads []string
	batch []string
	tx    []string
}

func (s script) run(t *testing.T, body string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = s.reads
	oh.Host.BatchResults = s.batch
	oh.Host.TxResults = s.tx
	return oh.RunMain(t, main, body)
}

// gates: the reads before the commit, every gate passing — the caller, the
// record, the group, the successor's role and tier, then `more` (the link's
// group and position), the members, and what is owed after the commit.
func gates(more ...string) []string {
	reads := []string{`[{"user_id":"user-1","is_active":1}]`, oh.NoRecord, ownedGroup, `[{"role":"ADMIN"}]`,
		`{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`}
	reads = append(reads, more...)
	return append(reads, members, oh.NothingOwed)
}

func transferring(tx ...string) script { return signedTransferring(`[]`, tx...) }

func signedTransferring(position string, tx ...string) script {
	return script{reads: gates(linkRead, position), batch: []string{oh.GuardReads(&genesis, owner, successor)}, tx: tx}
}

func indexOf(ops []oh.TxOp, fragment string) int {
	for i, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			return i
		}
	}
	return -1
}

// owedOf is every copy and announcement the commit owes — the home topic's own
// wake apart (oh.HomeWakeOwed), so a fact asserted of the copies cannot be met
// by it.
func owedOf(ops []oh.TxOp) []string {
	var out []string
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && !strings.Contains(op.SQL, "SELECT ?, ?, ?, 'wake'") {
			out = append(out, op.SQL+fmt.Sprint(op.Args))
		}
	}
	return out
}

func TestTransferOwner_isOneCommitOfHandOverRoomsEventCopiesAndRecord(t *testing.T) {
	ack := transferring(oh.TxAuto).run(t, transfer)

	// MUTATION: the rooms left after the commit (RemoveMemberFromGroupRooms) —
	// a failure there left the old owner in every room, still receiving them.
	ops := oh.CommitWith(t, "SET created_by = ?", "SET role = 'OWNER'", "SET left_at = ?, role = 'MEMBER'",
		"left_at IS NULL AND conversation_id IN (SELECT ref FROM commit_marks", "INSERT INTO events",
		"INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("conversation.transfer-owner", "user-1", oh.RequestKey("conv-1", "transfer-owner", "user-2", "n-1"))) {
		t.Fatalf("the record is the caller's own key for this group, successor and nonce; got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) ||
		!strings.Contains(ack, `"new_owner_user_id":"user-2"`) || !strings.Contains(ack, `"conversation_id":"conv-1"`) {
		t.Fatalf("the hand-over is answered as the client reads it, at its recorded seq; got %s", ack)
	}
	if !oh.HomeWakeOwed(ops, "conversation/conv-1") {
		t.Fatalf("the commit owes the conversation its wake; ops %v", ops)
	}
}

func TestTransferOwner_theOldOwnersExceptionsEndWithTheirMembership(t *testing.T) {
	transferring(oh.TxAuto).run(t, transfer)

	ops := oh.CommitWith(t, "SET left_at = ?, role = 'MEMBER'", "DELETE FROM conversation_privacy_exceptions WHERE conversation_id")
	if got := oh.ArgsOf(ops, "DELETE FROM conversation_privacy_exceptions WHERE conversation_id"); !strings.HasPrefix(got, "[[conv-1 user-1 ") {
		t.Fatalf("only the old owner's exceptions may go, never the successor's; got %s", got)
	}
}

func TestTransferOwner_isGuardedOnTheCallerStillOwningTheGroup(t *testing.T) {
	transferring(oh.TxAuto).run(t, transfer)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	// MUTATION: the guard dropped — a second transfer by the same owner, from
	// another device, announces a hand-over that never happened.
	if sql, args := oh.SQLOf(ops, "INSERT INTO idempotency_log"), oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(sql, "created_by = ?") ||
		!strings.Contains(args, "conv-1 user-1") {
		t.Fatalf("the record decides on the caller owning the group: %s %s", sql, args)
	}
}

func TestTransferOwner_aTransferWhoseOwnershipMovedIsRefusedAndWakesNobody(t *testing.T) {
	ack := transferring(oh.TxAutoRefused).run(t, transfer)

	// MUTATION: the refusal Done — the client keeps an ownership change that
	// never happened. Which refusal, by name, is built in SQL and executed in
	// tests/specs/conversation-transfer-owner-sql.test.ts.
	if !strings.Contains(ack, `"ok":false`) || strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("refused, for good; got %s", ack)
	}
	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	if sql := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(sql, "'not_owner'") ||
		!strings.Contains(sql, "'successor_not_admin'") || !strings.Contains(sql, "role = 'ADMIN'") {
		t.Fatalf("two facts in the guard, each refused by its own name; got %s", sql)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is woken; got %v", oh.Host.Publishes)
	}
}

func TestTransferOwner_everyMemberIsToldOnTheConversationsAxis(t *testing.T) {
	transferring(oh.TxAuto).run(t, transfer)

	all := strings.Join(owedOf(oh.CommitWith(t, "INSERT INTO fanout_owed")), "\n")
	// MUTATION: the copies to a selected audience — the commit takes the old
	// owner out, and their devices never learn they left.
	for _, feed := range []string{"user/user-1/feed", "user/user-2/feed", "user/user-3/feed"} {
		if !strings.Contains(all, feed) {
			t.Fatalf("%s is owed the hand-over: %s", feed, all)
		}
	}
	// MUTATION: the copies not canonical — the old owner's close shows no
	// conversation seq and erases nothing.
	if !strings.Contains(all, "conversation.owner-changed") || !strings.Contains(all, "'$.server_seq'") {
		t.Fatalf("the copies carry the conversation seq: %s", all)
	}
}

func TestTransferOwner_theOldOwnersLinkIsClaimedInTheTransfersOwnCommit(t *testing.T) {
	signedTransferring(`[]`, oh.TxAuto).run(t, transfer)

	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "SET created_by = ?")
	sql := oh.SQLOf(ops, "INSERT INTO group_state_links")
	// MUTATION: ON CONFLICT on the claim — a lost position is not the whole
	// transfer's failure.
	if strings.Contains(strings.ToUpper(sql), "ON CONFLICT") {
		t.Fatalf("a taken position must fail the whole transfer: %s", sql)
	}
	// MUTATION: the claim unguarded — a refused transfer signs out an owner
	// who stayed.
	if !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatalf("the link lands only where the transfer applies: %s", sql)
	}
	if indexOf(ops, "INSERT INTO group_state_links") > indexOf(ops, "SET created_by = ?") {
		t.Fatalf("the claim is the change's first statement (claimTaken)")
	}
	var chain []string
	for _, o := range owedOf(ops) {
		if strings.Contains(o, "group-state.changed") {
			chain = append(chain, o)
		}
	}
	// MUTATION: either announcement dropped — the members, or the old owner's
	// own devices, never pull the head without them.
	if len(chain) != 2 || !strings.Contains(chain[0]+chain[1], "acceptance_status") ||
		!strings.Contains(chain[0]+chain[1], "user/user-1/feed") {
		t.Fatalf("the members and the old owner are each owed the chain once; got %v", chain)
	}
}

func TestTransferOwner_aTakenPositionTransfersNothing(t *testing.T) {
	ack := signedTransferring(`[{"author_user_id":"user-3","author_sig":"other"}]`, oh.TxAuto).run(t, transfer)

	// MUTATION: the position read removed — the commit is sent for a position
	// another link holds.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.LinkPositionTaken) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a lost position is refused by name and writes nothing; ack %s tx %v", ack, oh.Host.TxOps)
	}
}

func TestTransferOwner_aPositionTakenAtTheCommitIsTheSameRefusal(t *testing.T) {
	signedTransferring(`[]`, oh.TxAuto).run(t, transfer)
	at := indexOf(oh.CommitWith(t, "INSERT INTO group_state_links"), "INSERT INTO group_state_links")
	results := make([]map[string]interface{}, at+1)
	for i := range results {
		results[i] = map[string]interface{}{"kind": "exec"}
	}
	results[at] = map[string]interface{}{"kind": "exec", "error": "constraint failed", "code": "CONSTRAINT_VIOLATION"}
	failed, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": at, "results": results})

	ack := signedTransferring(`[]`, string(failed)).run(t, transfer)

	// MUTATION: claimTaken nil — the builder's bare `taken`.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.LinkPositionTaken) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a claim lost in the commit is a lost position, and wakes nobody; got %s", ack)
	}
}

func TestTransferOwner_aLinkNoMemberAcceptsTransfersNothing(t *testing.T) {
	s := signedTransferring(`[]`, oh.TxAuto)
	s.batch = []string{oh.GuardReads(nil, owner, successor)} // nothing at seq 0
	ack := s.run(t, transfer)

	// MUTATION: the link's guard skipped for a free position.
	if !strings.Contains(ack, `"`+oh.ChainLinkRefused+`"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a link no member accepts is refused before anything is written; got %s", ack)
	}
}

func TestTransferOwner_membersItCouldNotReadHoldTheTransfer(t *testing.T) {
	s := transferring(oh.TxAuto)
	s.reads[len(s.reads)-2] = `` // the members read fails
	ack := s.run(t, transfer)

	// MUTATION: a failed audience read taken for "nobody to tell".
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || !oh.WroteNothing() {
		t.Fatalf("members it could not read hold the transfer, retryably; got %s", ack)
	}
}

func TestTransferOwner_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	// The caller is no owner any more: the ownership gate would refuse it.
	ack := script{reads: []string{`[{"user_id":"user-1","is_active":1}]`,
		oh.RecordedRow(t, decoded(t, transfer).digested(), true, 4, `{"result":{"conversation_id":"conv-1","new_owner_user_id":"user-2","server_seq":4}}`),
		oh.NothingOwed, `[{"conversation_type":"GROUP","created_by":"user-2","deleted":0}]`}}.run(t, transfer)

	// MUTATION: BeginWrite moved below the ownership gate — a retry whose
	// answer was lost is refused, and the client rolls back a transfer that
	// stood.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestTransferOwner_aSendWithTheLinkTheLastLeftOffIsTheSameRequest(t *testing.T) {
	// The transfer committed signed; a send of the same request without the link
	// (a row an older build queued) is answered from the record.
	ack := script{reads: []string{`[{"user_id":"user-1","is_active":1}]`,
		oh.RecordedRow(t, decoded(t, transfer).digested(), true, 4, `{"result":{"server_seq":4}}`),
		oh.NothingOwed}}.run(t, unsignedTransfer)

	// MUTATION: the link digested — a hand-over that landed is refused
	// request_key_reused, and the client rolls it back.
	if !strings.Contains(ack, `"deduped":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("answered as the hand-over that landed, writing nothing; got %s", ack)
	}
}

func TestTransferOwner_aRecordThatCouldNotBeReadIsRetryableAndWritesNothing(t *testing.T) {
	ack := script{reads: []string{`[{"user_id":"user-1","is_active":1}]`}}.run(t, transfer)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-tell is retryable and writes nothing; got %s", ack)
	}
}

func TestTransferOwner_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	ack := transferring().run(t, transfer)

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed transfer is retryable and announces nothing; got %s", ack)
	}
}

func TestTransferOwner_everyGateStillRefuses(t *testing.T) {
	head := []string{`[{"user_id":"user-1","is_active":1}]`, oh.NoRecord}
	for name, c := range map[string]struct {
		body  string
		reads []string
		want  string
	}{
		"to oneself":       {`{"conversation_id":"conv-1","new_owner_user_id":"user-1","nonce":"n-1"}`, head, `"VALIDATION_FAILED"`},
		"no nonce":         {`{"conversation_id":"conv-1","new_owner_user_id":"user-2"}`, head, `"VALIDATION_FAILED"`},
		"no group":         {transfer, append(head, `[]`), `"NOT_FOUND"`},
		"group unread":     {transfer, append(head, ``), `"STORAGE_ERROR"`},
		"a deleted group":  {transfer, append(head, `[{"conversation_type":"GROUP","created_by":"user-1","deleted":1}]`), `"NOT_FOUND"`},
		"not a group":      {transfer, append(head, `[{"conversation_type":"CHANNEL","created_by":"user-1","deleted":0}]`), `"VALIDATION_FAILED"`},
		"not the owner":    {transfer, append(head, `[{"conversation_type":"GROUP","created_by":"user-9","deleted":0}]`), `"AUTH_FORBIDDEN"`},
		"successor absent": {transfer, append(head, ownedGroup, `[]`), `"NOT_FOUND"`},
		"successor unread": {transfer, append(head, ownedGroup, ``), `"STORAGE_ERROR"`},
		"not an admin":     {transfer, append(head, ownedGroup, `[{"role":"MEMBER"}]`), `"AUTH_FORBIDDEN"`},
		"a free successor": {transfer, append(head, ownedGroup, `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"FREE"}]}`), `"TIER_GATE"`},
	} {
		ack := script{reads: c.reads, tx: []string{oh.TxAuto}}.run(t, c.body)
		// MUTATION: each gate removed in turn.
		if !strings.Contains(ack, c.want) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused %s and nothing written; got %s tx=%v", name, c.want, ack, oh.Host.TxOps)
		}
	}
}

func TestTransferOwner_aRunOverlappingOneThatLandedIsAnsweredFromItsRecord(t *testing.T) {
	// The first run was slow; the outbox sent again. This run found no
	// record, then the first committed: the group is user-2's now.
	s := script{reads: []string{`[{"user_id":"user-1","is_active":1}]`, oh.NoRecord,
		`[{"conversation_type":"GROUP","created_by":"user-2","deleted":0}]`}}
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = s.reads
	oh.Host.RecordLanded = oh.RecordedRow(t, decoded(t, transfer).digested(), true, 4,
		`{"result":{"conversation_id":"conv-1","new_owner_user_id":"user-2","server_seq":4}}`)

	ack := oh.RunMain(t, main, transfer)

	// MUTATION: the gate's refusal given as it stands — the client rolls back
	// a hand-over that happened.
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"deduped":true`) ||
		!strings.Contains(ack, `"server_seq":4`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("answered as the run that landed was, writing nothing; got %s", ack)
	}
}

func TestTransferOwner_aRefusalWithNoRunLandedStands(t *testing.T) {
	s := script{reads: []string{`[{"user_id":"user-1","is_active":1}]`, oh.NoRecord,
		`[{"conversation_type":"GROUP","created_by":"user-2","deleted":0}]`}}
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = s.reads

	ack := oh.RunMain(t, main, transfer)

	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.Host.RecordRereads) != 1 {
		t.Fatalf("refused, after one look at the record; got %s rereads=%d", ack, len(oh.Host.RecordRereads))
	}
}

// The successor is read as an ACCEPTED admin — the same fact the
// commit's guard holds (SuccessorAdminSQL) — so an admin whose membership is
// still pending is told by name that they are not a member yet.
func TestTransferOwner_bug916_theSuccessorIsReadAsAnAcceptedMember(t *testing.T) {
	transferring(oh.TxAuto).run(t, transfer)

	var read string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "SELECT role FROM conversation_participants") {
			read = q.Query
		}
	}
	// MUTATION: the acceptance clause dropped — a pending admin passes the
	// read, and is turned away only by the commit's guard.
	if !strings.Contains(read, "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") {
		t.Fatalf("the successor is an accepted member: %q", read)
	}
}

// The hand-over moves the owner in the chain with the rows, or not at all.

func TestTransferOwner_withoutItsLinkIsRefusedAndWritesNothing(t *testing.T) {
	reads := gates()
	ack := script{reads: reads[:len(reads)-2], tx: []string{oh.TxAuto}}.run(t, unsignedTransfer)

	// MUTATION: the link optional — the chain keeps naming an owner who is gone,
	// and nobody can sign the change that replaces them.
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a transfer is never applied without its hand-over; got %s", ack)
	}
}

func TestTransferOwner_aPlainDepartureLinkIsRefused(t *testing.T) {
	depart := oh.SignTestGroupLink("conv-1", &genesis, owner, "2026-10-02T10:00:00.000Z", successor)
	ack := signedTransferring(`[]`, oh.TxAuto).run(t, withLink(depart))

	// MUTATION: GuardDeparture kept for the transfer — the old owner signs
	// itself out and crowns nobody.
	if !strings.Contains(ack, `"`+oh.ChainLinkRefused+`"`) || len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("a hand-over crowns the successor; got %s", ack)
	}
}
