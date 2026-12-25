//go:build !wasip1

// join-request.create runs once, however often the outbox sends it: one commit holds the request, its
// event on the group's admins' topic and the push trigger, and its
// record; a current member's request changes nothing; a request found
// recorded is answered as it was.
//
// RULE FOR THIS FILE: every assertion traces to that contract. What the SQL
// does is executed in tests/specs/join-request-create-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const body = `{"conversation_id":"g1","user_id":"user-2","participant_id":"p-2","requested_at":"2026-10-06T10:00:00.000Z"}`

const finished = `[{"user_id":"user-2","is_active":1}]`

// The reads before the commit: the caller, the record, the group, the
// requester's tier (no profile, no subscription), the admins' blocks of the
// requester (none), the group's admins.
func reads(group string) []string {
	return []string{finished, oh.NoRecord, group, `{"rows":[]}`, `{"rows":[]}`, `[]`, `[{"user_id":"admin-1"},{"user_id":"owner-1"}]`}
}

const openGroup = `[{"is_public":1,"join_allowed_tiers":"","open":1}]`

// budget: the join-request budget's commit, which spends one.
const budget = oh.TxAuto

// writes is every write but the budget's: what the request itself wrote.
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

func decoded(t *testing.T, s string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(s), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestJoinRequest_isOneCommitAnsweredAtItsRecordedSeq(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.ClockMs = 1760000000000
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	ack := answeredOnce(t, oh.RunMain(t, main, body))

	// MUTATION: the admins' copies or the push trigger sent after the commit —
	// lost on a failure there, and sent again by a retry.
	ops := oh.CommitWith(t, "INSERT INTO conversation_participants", "INSERT INTO events",
		"INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	// The row records the seq it is announced at (its value
	// executed in the SQL spec).
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO conversation_participants"), "?, ?, "+oh.RowSeqSQL()) ||
		!strings.Contains(oh.ArgsOf(ops, "INSERT INTO conversation_participants"), "conversation/g1") {
		t.Fatal("the request records the conversation's seq")
	}
	// MUTATION: the key without requested_at — a re-request after a decline
	// is answered as the first request, and never made.
	key := oh.RecordKey("join-request.create", "user-2", oh.RequestKey("p-2", "2026-10-06T10:00:00.000Z", "g1"))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, key) {
		t.Fatalf("the record is keyed per attempt and per group, got %s", got)
	}
	insert := oh.SQLOf(ops, "INSERT INTO conversation_participants")
	// MUTATION: the request written where the guard refused — a member's row
	// is made PENDING or re-stamped.
	if !strings.Contains(insert, "applied = 1") {
		t.Fatalf("the request is written only where the guard held: %s", insert)
	}
	// MUTATION: without it a former member's re-request erases that they were
	// one, and the group can no longer fetch their keys.
	if !strings.Contains(insert, oh.EverMemberKeptSQL) || !strings.Contains(insert, "server_seq = excluded.server_seq") {
		t.Fatalf("a re-request keeps ever_member and records the new seq: %s", insert)
	}
	// The push trigger: what join-request-push-handler reads — the wake's type,
	// its ids and its seq, the conversation's (the handler's
	// one push per admin is keyed on that server fact, not the client's
	// requested_at).
	push := oh.ArgsOf(ops, "INSERT INTO fanout_owed")
	if !strings.Contains(push, "requests:join") || !strings.Contains(push, "join-request.created") ||
		!strings.Contains(push, "publish") ||
		!strings.Contains(push, `"participant_id":"g1:user-2"`) ||
		!strings.Contains(strings.Join(sqls(ops, "INSERT INTO fanout_owed"), ""), "'seq', s.next_seq") {
		t.Fatalf("requests:join is owed once, as the wake the handler parses, at the conversation's seq; got %s", push)
	}
	if !strings.Contains(ack, `"server_seq":9`) || !strings.Contains(ack, `"request_id":"g1:user-2"`) {
		t.Fatalf("the request is answered at the seq its record holds, got %s", ack)
	}
}

// A pending request is admins-only data. It rides the group's admins'
// topic, which every owner and admin reads — one promoted later replays it — and
// never the conversation's topic, which every member syncs.
func TestJoinRequest_bug1218_theRequestRidesTheAdminsTopicAlone(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	answeredOnce(t, oh.RunMain(t, main, body))

	ops := oh.CommitWith(t, "INSERT INTO conversation_participants", "INSERT INTO idempotency_log")
	// MUTATION: the request's event put back on the conversation's topic — a
	// member's device stores it and shows it once promoted.
	if bad := oh.EventOnConversation(ops, "join-request.created"); bad != "" {
		t.Fatalf("no request event on the conversation's topic: %s", bad)
	}
	// MUTATION: the admins' topic copy dropped — no admin hears of the request.
	if sql := oh.JoinRequestEventOnAdminsTopic(ops, "join-request.created"); sql == "" ||
		!strings.Contains(sql, "applied = 1") {
		t.Fatalf("the request is owed to the group's admins' topic where it applied; got %v", ops)
	}
	// MUTATION: the per-admin inbox copies kept — the admins of this moment
	// only, and a second stream of one row.
	if oh.SQLOf(ops, "a.role IN ('OWNER', 'ADMIN')") != "" {
		t.Fatal("no copy goes to the admins of this moment's own inboxes")
	}
}

func TestJoinRequest_aCurrentMembersRequestIsAnsweredApartAndAnnouncesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAutoRefused}

	ack := answeredOnce(t, oh.RunMain(t, main, body))

	// MUTATION: the guard removed — a member's row is re-stamped and a join
	// request announced and pushed to every admin.
	rec := oh.SQLOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log")
	if !strings.Contains(rec, "NOT EXISTS") || !strings.Contains(rec, "'ACCEPTED'") {
		t.Fatalf("the guard is: no current accepted row: %s", rec)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"already_member":true`) ||
		!strings.Contains(ack, `"admin_user_ids":["admin-1","owner-1"]`) {
		t.Fatalf("a current member is told apart from a request that waits, got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced; got %v", oh.Host.Publishes)
	}
}

func TestJoinRequest_aRequestOverAnOpenOneAnnouncesNothingAndStillNamesTheAdmins(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAutoRefused}

	oh.RunMain(t, main, body)

	commit := oh.CommitWith(t, "INSERT INTO idempotency_log")
	rec := oh.SQLOf(commit, "INSERT INTO idempotency_log")
	// MUTATION: the term dropped — an open request is stamped again, announced to
	// every admin and pushed.
	// The open-request term is in the guard (beside the answer's CASE): the record's guard
	// copies and the CASE all hold it.
	if strings.Count(rec, "COALESCE(requested_by, '') = user_id") < 2 ||
		!strings.Contains(rec, "AND NOT EXISTS (SELECT 1 FROM conversation_participants") {
		t.Fatalf("the guard holds the caller's own open request apart: %s", rec)
	}
	args := oh.ArgsOf(commit, "INSERT INTO idempotency_log")
	// MUTATION: the answer without admin_user_ids — the requester's device keeps the
	// row in flight and never shows itself.
	if !strings.Contains(args, `already_pending`) || !strings.Contains(args, `admin_user_ids`) {
		t.Fatalf("an open request asked again is answered already_pending, naming the admins: %s", args)
	}
	// MUTATION: the two answers swapped — a member is told its request waits.
	if !strings.Contains(args, "already_member") {
		t.Fatalf("a member asking again is still answered as one: %s", args)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced; got %v", oh.Host.Publishes)
	}
}

func TestJoinRequest_aRequestMadeAlreadyIsAnsweredAsItWasEvenByAGroupClosedSince(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	// No group read scripted: the replay is answered before the gates.
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, body), true, 4, `{"result":{"request_id":"p-2","admin_user_ids":["admin-9"],"server_seq":4}}`),
		oh.NothingOwed,
	}

	ack := answeredOnce(t, oh.RunMain(t, main, body))
	// MUTATION: the replay reading the admins again — it must answer the list the first answer gave.
	if !strings.Contains(ack, `"admin_user_ids":["admin-9"]`) {
		t.Fatalf("a replay returns the recorded admins, got %s", ack)
	}

	// MUTATION: BeginWrite below the group gate, or its answer ignored —
	// a request that landed is refused, or made PENDING again over a decline.
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v", oh.Host.TxOps)
	}
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was, got %s", ack)
	}
}

func TestJoinRequest_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	other := decoded(t, body)
	other.ConversationID = "g2"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, other, true, 4, `{"result":{"request_id":"p-2","server_seq":4}}`)}

	ack := answeredOnce(t, oh.RunMain(t, main, body))

	// MUTATION: the request handed to BeginWrite as less than it decoded (its
	// nonce): the conflict is the builder's (oramahost kills its own mutation);
	// the function's part is handing it the whole request — killed by the replay
	// test, whose recorded digest is the whole request's.
	if !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused, got %s", ack)
	}
}

func TestJoinRequest_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{finished}

	ack := answeredOnce(t, oh.RunMain(t, main, body))

	// MUTATION: BeginWrite's answer ignored (`if done` removed) — the write
	// runs on past a record it could not read.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("refused retryably, nothing written; got %s", ack)
	}
}

// The row's id is the server's, never the client's. A request to
// any open group naming "<G>:<victim>" as its participant_id took the primary
// key every admission of the victim into G derives, and each of them failed
// `taken` for good.
func TestJoinRequest_m2_theRowIdIsDerivedNeverTheClients(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	squat := `{"conversation_id":"g1","user_id":"user-2","participant_id":"G:victim",` +
		`"requested_at":"2026-10-06T10:00:00.000Z"}`

	ack := answeredOnce(t, oh.RunMain(t, main, squat))

	ops := oh.CommitWith(t, "INSERT INTO conversation_participants")
	args := oh.ArgsOf(ops, "INSERT INTO conversation_participants")
	// MUTATION: `pid` in the insert's arguments put back to req.ParticipantID —
	// the client's string is the primary key again.
	if strings.Contains(args, "G:victim") || !strings.HasPrefix(args, "[[g1:user-2 g1 user-2 ") {
		t.Fatalf("the request row is keyed <conversation>:<caller>, got %s", args)
	}
	if strings.Contains(ack, "G:victim") {
		t.Fatalf("the answer names the row's id, got %s", ack)
	}
}

func TestJoinRequest_aParticipantIdAnotherRowHoldsIsTaken(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = reads(openGroup)
	// The commit fails at the request itself (two seq statements, the record,
	// then the request), on a constraint.
	oh.Host.TxResults = []string{budget, failedAt(3)}

	ack := answeredOnce(t, oh.RunMain(t, main, body))

	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, `"taken"`) {
		t.Fatalf("a participant_id another row holds is refused taken, got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatal("nothing announced")
	}
}

func TestJoinRequest_theGatesStillRefuse(t *testing.T) {
	for name, c := range map[string]struct {
		group, code string
	}{
		"no such group": {`[]`, "NOT_FOUND"},
		"not public":    {`[{"is_public":0,"join_allowed_tiers":"","open":1}]`, "AUTH_FORBIDDEN"},
		// A direct chat, a room or a deleted group marked public.
		// Old code: is_public alone was read.
		"no live group": {`[{"is_public":1,"join_allowed_tiers":"","open":0}]`, "AUTH_FORBIDDEN"},
		"tier":          {`[{"is_public":1,"join_allowed_tiers":"VIP","open":1}]`, "TIER_GATE"},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-2"
		oh.Host.QueryResults = reads(c.group)
		oh.Host.TxResults = []string{budget}

		ack := answeredOnce(t, oh.RunMain(t, main, body))

		// MUTATION: each gate removed in turn.
		if !strings.Contains(ack, c.code) || len(writes(t)) != 0 {
			t.Fatalf("%s: refused %s, nothing written; got %s", name, c.code, ack)
		}
	}
}

// A group that bans the requester takes no request from them. (The read of the admins' personal blocks is gone: a block is a person's,
// a ban is the group's.)
func TestJoinRequest_feat1190_aBanRefusesTheRequestWithTheNeutralReason(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, openGroup, `{"rows":[]}`, `{"rows":[]}`, `[{"banned":1}]`}
	oh.Host.TxResults = []string{budget}

	ack := answeredOnce(t, oh.RunMain(t, main, body))

	// MUTATION: the check removed or read after the commit — a banned person
	// asks the admins again, and the admins are pushed.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || !strings.Contains(ack, `"reason":"join_request_not_accepted"`) ||
		!strings.Contains(ack, `"retryable":false`) {
		t.Fatalf("refused for good, by the neutral reason, got %s", ack)
	}
	if len(writes(t)) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing written, nothing announced; tx=%v", oh.Host.TxOps)
	}
	// A ban is never told to the banned party: nothing in the refusal says
	// "ban" or "block", in the reason or the message, and no admin is named.
	lower := strings.ToLower(ack)
	if strings.Contains(lower, "ban") || strings.Contains(lower, "block") {
		t.Fatalf("the refusal does not say why, got %s", ack)
	}
}

// MUTATION: the read's failure taken as "not banned" — a ban that could not be
// read lets the banned person through.
func TestJoinRequest_feat1190_anUnreadableBanCheckIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, openGroup, `{"rows":[]}`, `{"rows":[]}`}
	oh.Host.TxResults = []string{budget}

	ack := answeredOnce(t, oh.RunMain(t, main, body))

	if !strings.Contains(ack, `"retryable":true`) || len(writes(t)) != 0 {
		t.Fatalf("refused retryably, nothing written; got %s", ack)
	}
}

// The ban is asked about the group (a room's parent) and the requester, and a
// personal block is not asked at all.
func TestJoinRequest_feat1190_theBanReadNamesTheGroupAndTheRequester(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.ClockMs = 1760000000000
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	oh.RunMain(t, main, body)

	var found bool
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "user_blocks") {
			t.Fatalf("a personal block no longer governs who may ask: %s", q.Query)
		}
		if strings.Contains(q.Query, "FROM group_bans") {
			found = true
			if got := q.Args; got != `["g1","g1","user-2"]` {
				t.Fatalf("the read is for the group and the requester, got %s", got)
			}
		}
	}
	if !found {
		t.Fatal("the group's bans are read before the commit")
	}
}

// A ban that lands between the early read and the commit refuses the request
// in the commit, in the neutral words, and a member asking again is still
// answered as a member.
func TestJoinRequest_feat1190_theCommitsGuardAsksAgainAndRefusesNeutrally(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAutoRefused}

	oh.RunMain(t, main, body)

	rec := oh.SQLOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log")
	// MUTATION: the guard without the ban — a ban racing the request is missed.
	if !strings.Contains(rec, "FROM group_bans") {
		t.Fatalf("the guard holds NotBanned: %s", rec)
	}
	// MUTATION: the refusal naming a ban, or the member's answer lost.
	if !strings.Contains(rec, "join_request_not_accepted") || strings.Contains(strings.ToLower(rec), "'ban") {
		t.Fatalf("the stored refusal is the neutral one: %s", rec)
	}
	if !strings.Contains(oh.ArgsOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log"), "already_member") {
		t.Fatalf("a member asking again is still answered as one: %s", rec)
	}
}

func TestJoinRequest_onlyForOneself(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = []string{`[{"user_id":"user-3","is_active":1}]`}

	ack := answeredOnce(t, oh.RunMain(t, main, body))

	// MUTATION: the caller check removed — anyone files a request in another's name.
	if !strings.Contains(ack, "AUTH_FORBIDDEN") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a request in another's name is refused, got %s", ack)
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

// A returning member does not keep a prior ADMIN role, but the group's
// owner by created_by is still its owner — a removed owner who asks to rejoin
// is OWNER, not demoted to a MEMBER of their own group. Executed in
// tests/specs/join-request-create-sql.test.ts.
func TestJoinRequest_bug916_aRequestResetsTheRoleOnTheRowItRevives(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.ClockMs = 1760000000000
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	oh.RunMain(t, main, body)

	insert := oh.SQLOf(oh.CommitWith(t, "INSERT INTO conversation_participants"), "INSERT INTO conversation_participants")
	conflict := strings.Index(insert, "ON CONFLICT")
	// MUTATION: an unconditional 'MEMBER' (as it was) — a removed owner who
	// rejoins loses a role they still hold; or the old role kept — a returning
	// admin is an admin again without participant-promote.
	if conflict < 0 || !strings.Contains(insert[conflict:], "role = "+oh.RoleOnReturnSQL) {
		t.Fatalf("a re-request resets the role by the owner rule: %s", insert)
	}
}

// The answer names the group's admins, so the requester can
// show itself to them. The list is the group's current OWNER and ADMIN accounts,
// read before the commit, ordered and bounded, and recorded with the answer.
func TestJoinRequest_theAnswerNamesTheGroupsAdminsForTheRequesterToShowItselfTo(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.ClockMs = 1760000000000
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	ack := answeredOnce(t, oh.RunMain(t, main, body))

	// MUTATION: no list in the answer (the requester cannot know whom to show itself to).
	if !strings.Contains(ack, `"admin_user_ids":["admin-1","owner-1"]`) {
		t.Fatalf("the admins are answered, got %s", ack)
	}
	var read oh.SQLCall
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "a.role IN ('OWNER', 'ADMIN')") {
			read = q
		}
	}
	// MUTATION: members read as admins, a departed admin kept, an unbounded or unordered list.
	for _, want := range []string{"a.left_at IS NULL", "ORDER BY a.user_id", "LIMIT 50", "COALESCE(a.acceptance_status, 'ACCEPTED') = 'ACCEPTED'"} {
		if !strings.Contains(read.Query, want) {
			t.Fatalf("the admins read must hold %q: %s", want, read.Query)
		}
	}
	// It is recorded with the answer, in the commit.
	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO idempotency_log"), `admin-1`) {
		t.Fatalf("the record holds the admins it answered: %v", ops)
	}
}

// sqls is the SQL of every statement holding `fragment`.
func sqls(ops []oh.TxOp, fragment string) []string {
	var out []string
	for _, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			out = append(out, op.SQL)
		}
	}
	return out
}

// Every request is charged to the requester's budget, after
// the record; over it, nothing more is read or written. Old code: no budget —
// a request sent again with a fresh requested_at pushed every admin each time.
func TestJoinRequest_b5_aRequestOverTheBudgetIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":0}]}`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[]},{"rows":[{"hour_limit":20}]}]}`}

	ack := answeredOnce(t, oh.RunMain(t, main, body))

	if !strings.Contains(ack, `"RATE_LIMITED"`) || !strings.Contains(ack, oh.ReasonJoinRequestBudget) ||
		!strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("over budget is RATE_LIMITED by name, retryable; got %s", ack)
	}
	if len(writes(t)) != 0 || len(oh.Host.Queries) != 2 {
		t.Fatalf("nothing past the record is read or written; reads %v", oh.Host.Queries)
	}
	if !strings.Contains(strings.Join(oh.Host.TxOps, ""), "join-request:user-2") {
		t.Fatalf("charged to the requester's own budget: %v", oh.Host.TxOps)
	}
}

// The group still a live, public GROUP is a term of the commit's
// guard, refused by name. Old code: only is_public, and only before the commit.
func TestJoinRequest_aLivePublicGroupIsInTheGuard(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.QueryResults = reads(openGroup)
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	oh.RunMain(t, main, body)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	if !strings.Contains(oh.GuardOf(ops), "conversation_type = 'GROUP' AND status = 'ACTIVE'") ||
		!strings.Contains(record, "'not_accepting_requests'") {
		t.Fatalf("the guard holds a live public group, refused by name: %s", record)
	}
}
