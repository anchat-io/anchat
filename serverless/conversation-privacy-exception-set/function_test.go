//go:build !wasip1

// Exception writes merge, flag by flag.
//
// Every flag is optional. Absent keeps what is stored; only an explicit value
// writes. That is what keeps three things true:
//   - a build from before Wallet Cloak (ghost + voice only) never revokes a
//     Wallet Cloak exception;
//   - a device that has not yet synced another device's revoke cannot write the
//     old grant back — for Wallet Cloak that would hand an address out again;
//   - a flag that is already on is not a grant, so taking one exception back is
//     never tier-gated.
//
// The client-write rule: the merge is the commit's own — a flag
// left out is NULL in the statement and keeps the row's — and the private
// record, its Ghost Trail half on the conversation and the write's record are
// ONE commit. The merge and the conversation's event are executed in
// tests/specs/conversation-privacy-exception-set-sql.test.ts.
//
// RULE FOR THIS FILE: every assertion traces to that contract or to one the
// source states.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const ts = `"updated_at":"2026-09-15T12:00:00.000Z"`

// The device that decided, and how far it had read the feed. A revoke
// carries a base_seq the function never reads.
const (
	decider  = `"sender_device_id":"ios-b"`
	baseSeq  = `"base_seq":10`
	standing = `{"results":[{"rows":[{"device_id":"ios-b","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`
)

func body(fields string) string {
	return `{"conversation_id":"conv-1","user_id":"user-1",` + fields + `,` + ts + `,` + decider + `,` + baseSeq + `}`
}

func decoded(t *testing.T, raw string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(raw), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// stored renders the stored exception row the function reads for its gates.
func stored(ghost, voice, wallet int) string {
	if ghost == 0 && voice == 0 && wallet == 0 {
		return `[]`
	}
	return `[{"ghost_trail_exempt":` + itoa(ghost) + `,"voice_mask_exempt":` + itoa(voice) + `,"wallet_cloak_exempt":` + itoa(wallet) + `}]`
}

func itoa(v int) string {
	if v != 0 {
		return "1"
	}
	return "0"
}

// script: wallet → user_id, its record read (not made), participation, then
// `reads` (stored row first, then whatever the path reads), then the write's
// one commit.
func script(reads ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	q := []string{`[{"user_id":"user-1","is_active":1}]`, oh.NoRecord, `[{"c":1}]`}
	oh.Host.QueryResults = append(q, reads...)
	oh.Host.BatchResults = []string{standing}
	oh.Host.TxResults = []string{oh.TxAuto}
}

// voiceGrantReads: nothing stored, not a room, a VIP caller.
var voiceGrantReads = []string{stored(0, 0, 0), `[]`, `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"VIP"}]}`}

func mustAckOk(t *testing.T, ack string) {
	t.Helper()
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("the write must succeed; got %s", ack)
	}
}

// recordKey is the write's record for the decision every test sends.
var recordKey = oh.RecordKey("conversation.privacy-exception-set", "user-1",
	oh.RequestKey("conv-1", "user-1", "2026-09-15T12:00:00.000Z"))

func commit(t *testing.T) []oh.TxOp {
	t.Helper()
	return oh.CommitWith(t, "INSERT INTO conversation_privacy_exceptions", "INSERT INTO idempotency_log")
}

// upserted is the flags the merge writes, as the statement's args render them:
// "<nil>" for a flag the request leaves out.
func upserted(t *testing.T) string {
	t.Helper()
	return oh.ArgsOf(commit(t), "INSERT INTO conversation_privacy_exceptions")
}

func queried(fragment string) bool {
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, fragment) {
			return true
		}
	}
	return false
}

// conversationWrites: every statement of the commit that touches the
// conversation side — the participant projection, its marked set and event.
func conversationWrites(t *testing.T) []string {
	var out []string
	for _, op := range commit(t) {
		if strings.Contains(op.SQL, "UPDATE conversation_participants") || strings.Contains(op.SQL, "INSERT INTO commit_marks") ||
			strings.Contains(oh.ArgsOf([]oh.TxOp{op}, ""), "ghost-trail-exempt-changed") {
			out = append(out, op.SQL)
		}
	}
	return out
}

func TestExceptionSet_oldBuildKeepsAStoredWalletException(t *testing.T) {
	// An old build revokes Ghost Trail and knows nothing of Wallet Cloak.
	script(stored(1, 0, 1))

	mustAckOk(t, oh.RunMain(t, main, body(`"ghost_trail_exempt":0,"voice_mask_exempt":0`)))

	// MUTATION: an absent flag written as 0 — the Wallet Cloak exception is
	// revoked by a build that never knew it.
	if got := upserted(t); got != "[[conv-1 user-1 0 0 <nil> 2026-09-15T12:00:00.000Z conv-1 user-1 "+recordKey+" 0 0 <nil>]]" {
		t.Fatalf("the Wallet Cloak flag is left to the row; merge args %s", got)
	}
}

func TestExceptionSet_aStaleDeviceCannotWriteBackARevokedWalletException(t *testing.T) {
	// Another device already revoked Wallet Cloak (stored 0). This device, not yet
	// synced, changes Ghost Trail and sends only that flag.
	script(stored(1, 0, 0))

	mustAckOk(t, oh.RunMain(t, main, body(`"ghost_trail_exempt":0`)))

	// MUTATION: the merge done from the stored read — a revoke landing between
	// the read and the commit is written back over.
	if got := upserted(t); !strings.Contains(got, "0 <nil> <nil>") {
		t.Fatalf("only the Ghost Trail flag is written; merge args %s", got)
	}
	if oh.SQLOf(commit(t), "DELETE FROM conversation_privacy_exceptions") == "" {
		t.Fatal("a row with nothing left on is deleted in the same commit")
	}
}

func TestExceptionSet_revokingWhileAnotherFlagStaysIsNotTierGated(t *testing.T) {
	// Ghost Trail stays on; the Wallet Cloak exception is taken back.
	script(stored(1, 0, 1))

	mustAckOk(t, oh.RunMain(t, main, body(`"wallet_cloak_exempt":0`)))

	// MUTATION: granting judged by a flag being on rather than turned on.
	if queried("FROM subscriptions") || queried("FROM group_rooms") {
		t.Fatalf("a revoke must never be treated as a grant; queries were %v", oh.Host.Queries)
	}
}

func TestExceptionSet_resendingAFlagAlreadyOnIsNotAGrant(t *testing.T) {
	script(stored(0, 0, 1))

	mustAckOk(t, oh.RunMain(t, main, body(`"wallet_cloak_exempt":1`)))

	if queried("FROM subscriptions") || queried("SELECT conversation_type") {
		t.Fatalf("a flag already on must not be re-granted; queries were %v", oh.Host.Queries)
	}
}

// A Wallet Cloak exception is a DM's, and a DM has no server row — it is
// the granter's account record and a `privacy.exempt` deposit. A
// grant is refused by name on every conversation, with nothing read for it.
func TestExceptionSet_aWalletGrantIsRefusedOnEveryConversation(t *testing.T) {
	script(stored(0, 0, 0))

	ack := oh.RunMain(t, main, body(`"wallet_cloak_exempt":1`))

	// MUTATION: the refusal removed, or a conversation-type gate brought back
	// (the DM branch) — a row nothing honours.
	if !strings.Contains(ack, "VALIDATION_FAILED") || !strings.Contains(ack, reasonWalletCloakNotHere) || oh.Wrote() {
		t.Fatalf("a Wallet Cloak grant is refused by name, nothing written; got %s", ack)
	}
	if queried("conversation_type") {
		t.Fatalf("no conversation's type decides it; queries were %v", oh.Host.Queries)
	}
}

func TestExceptionSet_aGrantByAFreeCallerIsTierGated(t *testing.T) {
	script(stored(0, 0, 0), `[]`, `{"rows":[{"preferences":""}]}`, `{"rows":[]}`)

	ack := oh.RunMain(t, main, body(`"voice_mask_exempt":1`))

	// MUTATION: the tier gate removed — a FREE account lifts its protection.
	if !strings.Contains(ack, "TIER_GATE") || oh.Wrote() {
		t.Fatalf("want TIER_GATE and nothing written, got %s", ack)
	}
}

func TestExceptionSet_aGrantOnARoomIsRefused(t *testing.T) {
	script(stored(0, 0, 0), `[{"parent_group_id":"g-1"}]`)

	ack := oh.RunMain(t, main, body(`"ghost_trail_exempt":1`))

	// MUTATION: the room gate removed.
	if !strings.Contains(ack, "VALIDATION_FAILED") || oh.Wrote() {
		t.Fatalf("a grant on a room is refused, nothing written; got %s", ack)
	}
}

func TestExceptionSet_aVoiceMaskGrantIsStoredAndStaysPrivate(t *testing.T) {
	script(voiceGrantReads...)

	mustAckOk(t, oh.RunMain(t, main, body(`"voice_mask_exempt":1`)))

	if got := upserted(t); !strings.Contains(got, "<nil> 1 <nil>") {
		t.Fatalf("the grant writes only the Voice Mask flag; merge args %s", got)
	}
	// MUTATION: the conversation half written whatever the request carries —
	// the other member learns an exception changed.
	if got := conversationWrites(t); len(got) != 0 {
		t.Fatalf("a Voice Mask grant must not reach the conversation; wrote %v", got)
	}
}

func TestExceptionSet_aRequestWithNoFlagIsRefused(t *testing.T) {
	script()

	ack := oh.RunMain(t, main, `{"conversation_id":"conv-1","user_id":"user-1",`+ts+`}`)

	if !strings.Contains(ack, "VALIDATION_FAILED") {
		t.Fatalf("a request that sets nothing must be refused; got %s", ack)
	}
}

func TestExceptionSet_aFailedStoredReadRefusesRetryably(t *testing.T) {
	script("")

	ack := oh.RunMain(t, main, body(`"ghost_trail_exempt":0`))

	if !strings.Contains(ack, "STORAGE_ERROR") || !strings.Contains(ack, `"retryable":true`) || oh.Wrote() {
		t.Fatalf("a failed read must refuse as retryable rather than guess; got %s", ack)
	}
}

func TestExceptionSet_aWalletOnlyWritePublishesNothingOnTheConversation(t *testing.T) {
	// Ghost Trail stays on; only the Wallet Cloak exception is taken back. Any
	// conversation event now would tell the other member an exception changed.
	script(stored(1, 0, 1))

	mustAckOk(t, oh.RunMain(t, main, body(`"wallet_cloak_exempt":0`)))

	if got := conversationWrites(t); len(got) != 0 {
		t.Fatalf("a Wallet Cloak write must not reach the conversation; wrote %v", got)
	}
}

// The Ghost Trail half is the conversation's own event at the conversation
// topic's own seq, in the same commit — the axis the participant row is
// ordered on — never a copy delivered after it at whatever seq.
func TestExceptionSet_aGhostTrailWriteReachesTheConversationInTheSameCommit(t *testing.T) {
	script(stored(1, 0, 1))

	mustAckOk(t, oh.RunMain(t, main, body(`"ghost_trail_exempt":0`)))

	ops := commit(t)
	// MUTATION: the conversation half left out, or moved after the commit.
	if got := oh.ArgsOf(ops, "UPDATE conversation_participants"); got != "[[0 conv-1 user-1 "+recordKey+"]]" {
		t.Fatalf("the participant's flag is written in the commit; got %s", got)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO commit_marks"); !strings.Contains(got, "conv-1") {
		t.Fatalf("the conversation is marked for its own seq in the commit; got %s", got)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO events"); !strings.Contains(got, "participant.ghost-trail-exempt-changed") {
		t.Fatalf("the conversation's event is appended in the commit; got %s", got)
	}
}

func TestExceptionSet_isOneCommitAnsweredAtTheFeedsSeq(t *testing.T) {
	script(stored(1, 0, 1))

	ack := oh.RunMain(t, main, body(`"ghost_trail_exempt":0`))

	// MUTATION: the record outside the decision's commit — a failure between
	// leaves the decision with no record, and a retry decides again.
	ops := commit(t)
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("conversation.privacy-exception-set", "user-1", oh.RequestKey("conv-1", "user-1", "2026-09-15T12:00:00.000Z"))) {
		t.Fatalf("the record is the caller's own key for this decision, got %s", got)
	}
	if got := oh.ArgsOf(ops, "UPDATE event_seq SET next_seq = next_seq + 1 WHERE topic = ?"); !strings.Contains(got, "user/user-1/feed") {
		t.Fatalf("the feed is the write's home, got %s", got)
	}
	if !strings.Contains(ack, `"server_seq":9`) || !strings.Contains(ack, `"conversation_id":"conv-1"`) {
		t.Fatalf("answered at the feed's seq; got %s", ack)
	}
	if !oh.HomeWakeOwed(ops, "user/user-1/feed") {
		t.Fatalf("the commit owes the feed its wake; ops %v", ops)
	}
}

// Both people of a chat can decide in the same millisecond; without the user
// in the key the second write would be acked as a retry and never stored.
func TestExceptionSet_theRequestKeyNamesTheUser(t *testing.T) {
	if oh.RequestKey("conv-1", "user-1", "t") == oh.RequestKey("conv-1", "user-2", "t") {
		t.Fatal("two users' decisions share no key")
	}
	script(stored(1, 0, 1))
	oh.RunMain(t, main, body(`"ghost_trail_exempt":0`))
	// MUTATION: the user dropped from the key.
	if q := oh.Host.Queries[1]; !strings.Contains(q.Args, oh.RecordKey("conversation.privacy-exception-set", "user-1",
		oh.RequestKey("conv-1", "user-1", "2026-09-15T12:00:00.000Z"))) {
		t.Fatalf("the record is looked up under the user's own key; got %s", q.Args)
	}
}

func TestExceptionSet_aRequestMadeAlreadyIsAnsweredAsItWasWhereTheGatesWouldRefuse(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	sent := body(`"wallet_cloak_exempt":1`)
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`,
		oh.RecordedRow(t, decoded(t, sent), true, 4, `{"result":{"conversation_id":"conv-1","server_seq":4}}`),
		oh.NothingOwed, `[]`} // no longer a participant

	ack := oh.RunMain(t, main, sent)

	// MUTATION: the record read removed, or after the gates.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) || strings.Count(ack, `"ok":`) != 1 {
		t.Fatalf("a replay is answered once, as it was; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v", oh.Host.TxOps)
	}
}

func TestExceptionSet_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`,
		oh.RecordedRow(t, decoded(t, body(`"wallet_cloak_exempt":0`)), true, 4, `{"result":{"conversation_id":"conv-1","server_seq":4}}`)}

	ack := oh.RunMain(t, main, body(`"wallet_cloak_exempt":1`))

	// MUTATION: the digest not compared — a grant under the key of a revoke is
	// answered as made.
	if !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("another request under a recorded key is refused, got %s", ack)
	}
}

func TestExceptionSet_aRecordCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`} // the record read fails

	ack := oh.RunMain(t, main, body(`"ghost_trail_exempt":0`))

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, nothing written; got %s", ack)
	}
}

func TestExceptionSet_aNonParticipantDecidesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":1}]`, oh.NoRecord, `[]`}
	oh.Host.BatchResults = []string{standing}

	ack := oh.RunMain(t, main, body(`"ghost_trail_exempt":0`))

	// MUTATION: the membership gate removed.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || oh.Wrote() {
		t.Fatalf("want AUTH_FORBIDDEN and nothing written, got %s", ack)
	}
}

// A failed read of the room mapping read as "not a room", and a
// grant went onto a room — a row nothing honours and nothing lists.
func TestExceptionSet_aFailedRoomReadRefusesTheGrantRetryably(t *testing.T) {
	script(stored(0, 0, 0), "")

	ack := oh.RunMain(t, main, body(`"ghost_trail_exempt":1`))

	// MUTATION: the read's result ignored, as it was.
	if !strings.Contains(ack, "STORAGE_ERROR") || !strings.Contains(ack, `"retryable":true`) || oh.Wrote() {
		t.Fatalf("a failed room read refuses retryably, nothing written; got %s", ack)
	}
}

// The decider is a device the session proves, and a grant says
// how far that device had read the feed.
func TestExceptionSet_aGrantWithoutItsBaseSeqIsRefused(t *testing.T) {
	script(voiceGrantReads...)
	noBase := `{"conversation_id":"conv-1","user_id":"user-1","voice_mask_exempt":1,` + ts + `,` + decider + `}`

	ack := oh.RunMain(t, main, noBase)

	// MUTATION: base_seq optional on a grant — an old build's grant lands
	// whatever another device decided meanwhile.
	if !strings.Contains(ack, "VALIDATION_FAILED") || oh.Wrote() {
		t.Fatalf("a grant without base_seq is refused, nothing written; got %s", ack)
	}
}

func TestExceptionSet_aRevokeNeedsNoBaseSeq(t *testing.T) {
	script(stored(1, 0, 1))
	noBase := `{"conversation_id":"conv-1","user_id":"user-1","wallet_cloak_exempt":0,` + ts + `,` + decider + `}`

	mustAckOk(t, oh.RunMain(t, main, noBase))
}

func TestExceptionSet_aRequestNamingNoDeviceIsRefused(t *testing.T) {
	script(stored(1, 0, 1))
	anonymous := `{"conversation_id":"conv-1","user_id":"user-1","wallet_cloak_exempt":0,` + ts + `}`

	ack := oh.RunMain(t, main, anonymous)

	// MUTATION: the device optional — a decision recorded as nobody's.
	if !strings.Contains(ack, "VALIDATION_FAILED") || oh.Wrote() {
		t.Fatalf("a decision names its device, nothing written; got %s", ack)
	}
}

func TestExceptionSet_aRemovedDeviceDecidesNothing(t *testing.T) {
	script(stored(1, 0, 1))
	oh.Host.BatchResults = []string{`{"results":[{"rows":[]},{"rows":[{"device_id":"ios-b"}]},{"rows":[]},{"rows":[]},{"rows":[{"session_device_id":"did-test"}]},{"rows":[]}]}`}

	ack := oh.RunMain(t, main, body(`"wallet_cloak_exempt":0`))

	// MUTATION: the device gate dropped — a removed phone, session still
	// honoured, revokes (or grants) as the account.
	if !strings.Contains(ack, "DEVICE_REVOKED") || oh.Wrote() {
		t.Fatalf("a removed device decides nothing; got %s", ack)
	}
}

// What the commit keeps of each decision, and what its guard is asked.
func TestExceptionSet_everyFlagTheRequestCarriesIsKeptAsTheLastDecision(t *testing.T) {
	script(stored(0, 1, 0), `[]`, `{"rows":[{"preferences":""}]}`, `{"rows":[{"tier":"VIP"}]}`)

	mustAckOk(t, oh.RunMain(t, main, body(`"ghost_trail_exempt":1,"voice_mask_exempt":0`)))

	ops := oh.CommitWith(t, "INSERT INTO conversation_privacy_decisions")
	// MUTATION: the decision not kept, or kept under a device the session did
	// not prove, or without the feed's seq — a later stale grant is judged
	// against nothing.
	if got := oh.ArgsOf(ops, "INSERT INTO conversation_privacy_decisions"); got !=
		"[[conv-1 user-1 ios-b user/user-1/feed 1 0 <nil> "+recordKey+"]]" {
		t.Fatalf("the decision args; got %s", got)
	}
	if sql := oh.SQLOf(ops, "INSERT INTO conversation_privacy_decisions"); !strings.Contains(sql, "event_seq") ||
		!strings.Contains(sql, "idempotency_log") {
		t.Fatalf("the decision is at the feed's seq and only where the write applied; got %s", sql)
	}
}

func TestExceptionSet_theGuardAsksEachFlagAgainstTheOtherDevicesDecisions(t *testing.T) {
	script(voiceGrantReads...)

	mustAckOk(t, oh.RunMain(t, main, body(`"voice_mask_exempt":1`)))

	ops := commit(t)
	log := oh.ArgsOf(ops, "INSERT INTO idempotency_log")
	// Per flag: whether it is switched on, the row it would be on in, the
	// decisions of OTHER devices above base_seq 10. MUTATION: the device left
	// out (a device's own decisions refuse it), or base_seq not the request's.
	want := "0 conv-1 user-1 conv-1 user-1 ios-b 10 1 conv-1 user-1 conv-1 user-1 ios-b 10 0 conv-1 user-1 conv-1 user-1 ios-b 10"
	if !strings.Contains(log, want) {
		t.Fatalf("the guard's args are the three flags in order; got %s", log)
	}
	sql := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	for _, part := range []string{"device_id <> ?", "server_seq > ?", "FROM conversation_privacy_decisions"} {
		if !strings.Contains(sql, part) {
			t.Fatalf("the record is guarded by %q; got %s", part, sql)
		}
	}
}

// A grant the guard refused is answered with its refusal, for good, and
// nothing of it is announced.
func TestExceptionSet_aGrantThatDidNotKnowOfAnotherDevicesDecisionIsRefusedForGood(t *testing.T) {
	script(voiceGrantReads...)
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	ack := oh.RunMain(t, main, body(`"voice_mask_exempt":1`))

	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, staleGrantReason) ||
		!strings.Contains(ack, `"retryable":false`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("refused for good, announced nowhere; got %s", ack)
	}
}
