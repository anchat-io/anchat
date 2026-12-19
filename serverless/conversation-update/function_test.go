//go:build !wasip1

// `crypto_model` is fixed when a conversation is created and cannot be patched
// (migration 0050).
//
// Leaving it out of the allowlist is not enough on its own: the loop that
// consumes that map SKIPS a column it does not allow and carries on, so a patch
// of {name, crypto_model} would change the name, discard the model and answer
// OK — "your change applied" and "half of it was thrown away" as the same
// reply. For a column whose entire purpose is that it never changes, the caller
// has to hear that it never changes.
//
// And conversation.update runs once, however often the outbox sends it: one commit holds the edit, its event,
// every participant's copy — the row as the commit wrote it — and its record,
// guarded on what its tier gates judged; a request found recorded is answered
// as it was.
//
// RULE FOR THIS FILE: every assertion traces to those contracts. The guard and
// the payloads are EXECUTED in tests/specs/conversation-update-sql.test.ts.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const updatedAt = "2026-09-23T10:00:00.000Z"

func TestConversationUpdate_refusesToChangeTheCryptoModel(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"

	ack := oh.RunMain(t, main,
		`{"conversation_id":"conv-1","updated_at":"`+updatedAt+`",`+
			`"changes":{"crypto_model":"archive"}}`)

	if !strings.Contains(ack, "VALIDATION_FAILED") {
		t.Fatalf("changing the crypto model must be refused; ack was %s", ack)
	}
	if !strings.Contains(ack, "cannot be changed") {
		t.Fatalf("the refusal must say why; ack was %s", ack)
	}
}

func TestConversationUpdate_refusesEvenAlongsideALegitimateChange(t *testing.T) {
	// THE ONE THAT MATTERS. A patch carrying both is the shape that would
	// otherwise succeed quietly: the name lands, the model is dropped on the
	// floor, and the caller is told the whole patch applied. Refusing the whole
	// request is the only answer that is true.
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"

	ack := oh.RunMain(t, main,
		`{"conversation_id":"conv-1","updated_at":"`+updatedAt+`",`+
			`"changes":{"name":"New name","crypto_model":"archive"}}`)

	if !strings.Contains(ack, "VALIDATION_FAILED") {
		t.Fatalf("a patch that also changes the crypto model must be refused; ack was %s", ack)
	}
	if wroteConversation(t) {
		t.Fatalf("nothing may be written when the model is in the patch; executes were %v, tx %v",
			oh.Host.Executes, oh.Host.TxOps)
	}
}

func TestConversationUpdate_refusesBeforeReachingAuth(t *testing.T) {
	// The refusal is about the request, not about who is making it. Checked
	// before the caller is resolved so an unauthenticated probe gets the same
	// answer, and the guard cannot be sidestepped by failing auth first.
	oh.ResetHost()
	oh.Host.CallerJWT = ""

	ack := oh.RunMain(t, main,
		`{"conversation_id":"conv-1","updated_at":"`+updatedAt+`",`+
			`"changes":{"crypto_model":"archive"}}`)

	if !strings.Contains(ack, "VALIDATION_FAILED") {
		t.Fatalf("the model guard runs before auth; ack was %s", ack)
	}
}

const nameEdit = `{"conversation_id":"conv-1","updated_at":"` + updatedAt + `","nonce":"n1","base_seq":7,"changes":{"name":"New"}}`

const finished = `[{"user_id":"user-1","is_active":1}]`

// group: the conversation row as the edit reads it, made by user-1 (the
// caller of `edit`, so its OWNER).
func group(tiers string, public int, avatar string) string {
	return groupBy("user-1", tiers, public, avatar)
}

// groupBy: the same row made by `owner`.
func groupBy(owner, tiers string, public int, avatar string) string {
	return fmt.Sprintf(`[{"conversation_type":"GROUP","created_by":%q,"is_public":%d,"join_allowed_tiers":%q,"avatar_url":%q,"public_avatar_cid":""}]`,
		owner, public, tiers, avatar)
}

// edit runs `changes` by an admin on `tier` of the group `conv`, the commit
// answered `tx` ("" fails it), `more` read after the tier.
func edit(t *testing.T, tier, conv, changes, tx string, more ...string) string {
	t.Helper()
	return editThen(t, tier, conv, changes, tx, more, nil)
}

// groupRow: the group as a refusal reads it back for the caller (restore).
const groupRow = `[{"data":"{\"conversation_id\":\"conv-1\",\"name\":\"Old\",\"server_seq\":9}","server_seq":9}]`

// editThen is edit with `after` read in place of the owed jobs, when the
// commit failed and so owed none: the group as a refusal of the commit sends it
// back.
func editThen(t *testing.T, tier, conv, changes, tx string, more, after []string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	reads := []string{finished, oh.NoRecord, conv, `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"` + tier + `"}]}`}
	oh.Host.QueryResults = append(reads, more...)
	if after == nil {
		oh.Host.QueryResults = append(oh.Host.QueryResults, oh.NothingOwed)
	} else {
		oh.Host.QueryResults = append(oh.Host.QueryResults, after...)
	}
	if tx != "" {
		oh.Host.TxResults = []string{tx}
	}
	storedAvatars(changes)
	return oh.RunMain(t, main,
		`{"conversation_id":"conv-1","updated_at":"`+updatedAt+`","nonce":"n1","base_seq":7,"changes":`+changes+`}`)
}

// avatarBytes is the stored size of a test's avatar: an honest one, within
// the cap.
const avatarBytes = 180_000

// storedAvatars scripts storage_stat measuring each avatar file `changes`
// names at avatarBytes, unless statOverride scripts the stat itself.
func storedAvatars(changes string) {
	if statOverride != nil {
		statOverride()
		return
	}
	var c struct {
		AvatarURL       string `json:"avatar_url"`
		PublicAvatarCID string `json:"public_avatar_cid"`
	}
	_ = json.Unmarshal([]byte(changes), &c)
	for _, v := range []string{c.AvatarURL, c.PublicAvatarCID} {
		if cid := oh.AvatarCID(v); cid != "" {
			oh.StoredAs(cid, avatarBytes)
		}
	}
}

// statOverride, when set, scripts storage_stat in place of storedAvatars.
var statOverride func()

func decoded(t *testing.T, raw string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(raw), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// statements is every write the function made, as the SQL and its JSON args.
func statements(t *testing.T) []oh.SQLCall {
	t.Helper()
	out := append([]oh.SQLCall{}, oh.Host.Executes...)
	for _, raw := range oh.WriteTxs(t) {
		var batch struct {
			Ops []oh.TxOp `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			t.Fatalf("decode transaction: %v", err)
		}
		for _, op := range batch.Ops {
			args, _ := json.Marshal(op.Args)
			out = append(out, oh.SQLCall{Query: op.SQL, Args: string(args)})
		}
	}
	return out
}

// theEdit is the conversation UPDATE the edit made (its SparseSet), if any.
func theEdit(t *testing.T) (oh.SQLCall, bool) {
	t.Helper()
	for _, e := range statements(t) {
		if strings.HasPrefix(strings.TrimSpace(e.Query), "UPDATE conversations SET") && strings.Contains(e.Query, "CASE WHEN") {
			return e, true
		}
	}
	return oh.SQLCall{}, false
}

// wroteConversation: any write at all to the conversations row.
func wroteConversation(t *testing.T) bool {
	t.Helper()
	for _, e := range statements(t) {
		if strings.Contains(e.Query, "UPDATE conversations") {
			return true
		}
	}
	return false
}

// guardArgs: the arguments of the record's guard — the conversation, whether
// the join list was judged, the list judged, whether privacy was.
func guardArgs(t *testing.T) string {
	t.Helper()
	return oh.ArgsOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log")
}

func TestConversationUpdate_isOneCommitOfEditEventCopiesAndRecord(t *testing.T) {
	ack := edit(t, "VIP", group("", 0, ""), `{"name":"New"}`, oh.TxAuto)

	// MUTATION: the announcement after the commit (BuildConversationWake +
	// PublishWakeMany) — it carried another commit's row at this one's seq.
	ops := oh.CommitWith(t, "UPDATE conversations SET", "INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("conversation.update", "user-1", oh.RequestKey("conv-1", "update", "n1"))) {
		t.Fatalf("the record is the caller's own key for this conversation and nonce; got %s", got)
	}
	if sql := oh.SQLOf(ops, "UPDATE conversations SET"); !strings.Contains(sql, "last_seq = (SELECT next_seq FROM event_seq") {
		t.Fatalf("the row records the seq it is announced at: %s", sql)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) || !strings.Contains(ack, `"conversation_id":"conv-1"`) {
		t.Fatalf("the edit is answered with the seq its record holds (markUpdateSynced); got %s", ack)
	}
	if !oh.HomeWakeOwed(ops, "conversation/conv-1") {
		t.Fatalf("the commit owes the conversation its wake; ops %v", ops)
	}
}

func TestConversationUpdate_theEventAndEveryCopyAreTheRowAsTheCommitWroteIt(t *testing.T) {
	edit(t, "VIP", group("", 0, ""), `{"name":"New"}`, oh.TxAuto)

	ops := oh.CommitWith(t, "INSERT INTO events", "INSERT INTO fanout_owed")
	for _, frag := range []string{"INSERT INTO events", "INSERT INTO fanout_owed"} {
		// MUTATION: a static payload of the request's changes — members are
		// told the columns it named, not the row.
		if sql := oh.SQLOf(ops, frag); !strings.Contains(sql, "'join_allowed_tiers', COALESCE(c.join_allowed_tiers") ||
			!strings.Contains(sql, "'$.server_seq'") {
			t.Fatalf("%s carries the whole row at the edit's seq: %s", frag, sql)
		}
	}
	// MUTATION: AcceptedFeeds, or every row — a pending invitee's invitation
	// goes stale, or a pending requester learns the group.
	if sql := oh.SQLOf(ops, "INSERT INTO fanout_owed"); !strings.Contains(sql, "requested_by IS NOT NULL") {
		t.Fatalf("every participant's feed, never a pending requester: %s", sql)
	}
}

func TestConversationUpdate_theEditIsWrittenOnlyWhereTheGuardHeld(t *testing.T) {
	edit(t, "VIP", group("", 0, ""), `{"name":"New"}`, oh.TxAuto)

	update, _ := theEdit(t)
	// MUTATION: w.Applied() dropped from the UPDATE — a refused edit is
	// written anyway, unannounced.
	if !strings.Contains(update.Query, "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatalf("the edit is written only where its record says it applied: %s", update.Query)
	}
	// Nothing judged: the guard asks for nothing but the row.
	if got := guardArgs(t); !strings.Contains(got, "conv-1 0  0") {
		t.Fatalf("an edit no gate rested on is guarded on nothing; got %s", got)
	}
}

// VIP-only is a VIP's to set — judged on a CHANGE, so
// a Premium admin of a group a VIP made VIP-only still edits it.
func TestConversationUpdate_aPremiumAdminCannotMakeItVIPOnly(t *testing.T) {
	ack := edit(t, "PREMIUM", group("PREMIUM,VIP", 0, ""), `{"join_allowed_tiers":"VIP"}`, oh.TxAuto, groupRow)
	if !strings.Contains(ack, `"TIER_GATE"`) || wroteConversation(t) {
		t.Fatalf("VIP-only is a VIP's to set, and nothing is written; ack was %s", ack)
	}
}

func TestConversationUpdate_aPremiumAdminOfAVIPOnlyGroupStillEditsIt(t *testing.T) {
	// The list arrives unchanged with the edit (as stored, spacing aside): not
	// a change, so not judged — but written only over that same list.
	edit(t, "PREMIUM", group("VIP", 0, ""), `{"name":"New","join_allowed_tiers":" VIP"}`, oh.TxAuto)
	if _, ok := theEdit(t); !ok {
		t.Fatalf("an unchanged list is not a change; writes were %v", statements(t))
	}
	// MUTATION: the judged list not made the guard — a VIP admin opens the
	// group in between, and this Premium admin writes VIP-only back over it.
	if got := guardArgs(t); !strings.Contains(got, "conv-1 1 VIP 0") {
		t.Fatalf("the list it rested on is the guard; got %s", got)
	}
}

func TestConversationUpdate_aPremiumAdminMayOpenAVIPOnlyGroupFurther(t *testing.T) {
	edit(t, "PREMIUM", group("VIP", 0, ""), `{"join_allowed_tiers":"PREMIUM,VIP"}`, oh.TxAuto)
	if _, ok := theEdit(t); !ok {
		t.Fatalf("opening it to Premium admits its Premium admin; writes were %v", statements(t))
	}
	// A list this admin may set whatever stands: nothing to guard.
	if got := guardArgs(t); !strings.Contains(got, "conv-1 0 VIP 0") {
		t.Fatalf("a list the admin may set rests on nothing; got %s", got)
	}
}

func TestConversationUpdate_aVIPAdminMayMakeItVIPOnly(t *testing.T) {
	edit(t, "VIP", group("", 0, ""), `{"join_allowed_tiers":"VIP"}`, oh.TxAuto)
	if _, ok := theEdit(t); !ok {
		t.Fatalf("a VIP may make it VIP-only; writes were %v", statements(t))
	}
}

func TestConversationUpdate_aFreeAdminsEditRestsOnTheGroupStayingPrivate(t *testing.T) {
	edit(t, "FREE", group("", 0, ""), `{"name":"New"}`, oh.TxAuto,
		`{"rows":[{"n":2}]}`, `{"rows":[{"n":1}]}`) // seats, private groups owned

	// MUTATION: judgedPrivate never set — another admin makes the group public
	// in between, and a FREE admin edits a group beyond the Free limits.
	if got := guardArgs(t); !strings.Contains(got, "conv-1 0  1") {
		t.Fatalf("a FREE admin's edit is guarded on the group being private; got %s", got)
	}
}

func TestConversationUpdate_anEditWhoseJudgedStateMovedIsRefusedForGood(t *testing.T) {
	edit(t, "PREMIUM", group("VIP", 0, ""), `{"join_allowed_tiers":"VIP"}`, oh.TxAutoRefused)

	// The refusal is built in SQL (executed, with its details, by
	// tests/specs/conversation-update-sql.test.ts); here, that the record holds
	// it, that it names TIER_GATE group_changed and that it carries the group.
	// MUTATION: the refusal Done — the client keeps a list this admin may not
	// set, that the server never wrote; or the restore dropped — the device
	// keeps the value it laid over the row.
	sql := oh.SQLOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log")
	for _, frag := range []string{"'TIER_GATE'", "'group_changed'", "'restore'", "'conversation.updated'"} {
		if !strings.Contains(sql, frag) {
			t.Fatalf("the stored refusal holds %s: %s", frag, sql)
		}
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("an edit that did not apply wakes nobody; got %v", oh.Host.Publishes)
	}
}

func TestConversationUpdate_refusesAJoinListForAConversationThatIsNotAGroup(t *testing.T) {
	ack := edit(t, "VIP", `[{"conversation_type":"CHANNEL","is_public":0,"join_allowed_tiers":"","avatar_url":"","public_avatar_cid":""}]`,
		`{"join_allowed_tiers":"VIP"}`, oh.TxAuto)
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || wroteConversation(t) {
		t.Fatalf("who may join is a group's alone; ack was %s", ack)
	}
}

// jobsOwed is the unpin jobs the commit owes, as their args.
func jobsOwed(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, op := range oh.CommitWith(t, "UPDATE conversations SET") {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && strings.Contains(fmt.Sprint(op.Args), oh.JobUnpinSuperseded) {
			if !strings.Contains(op.SQL, "FROM idempotency_log WHERE key = ? AND applied = 1") {
				t.Fatalf("an unpin is owed only where the edit applied: %s", op.SQL)
			}
			out = append(out, fmt.Sprint(op.Args))
		}
	}
	return out
}

func TestConversationUpdate_theSupersededAvatarIsAnUnpinTheCommitOwes(t *testing.T) {
	edit(t, "VIP", group("", 0, "ipfs://QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"), `{"avatar_url":"ipfs://QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"}`, oh.TxAutoRefused)

	// MUTATION: the job dropped — the replaced blob stays pinned for good; or unpinned after the commit, by a run whose edit was
	// refused, from under the avatar the row still names.
	// The job names the group, never a file: it releases what the group
	// claimed and no longer shows, read when it runs.
	if jobs := jobsOwed(t); len(jobs) != 1 || !strings.Contains(jobs[0], `{"owner":"conversation:conv-1"}`) {
		t.Fatalf("the replaced avatar is owed one release, in the commit; got %v", jobs)
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, "unpin") {
			t.Fatalf("a refused edit unpins nothing; logs %v", oh.Host.Logs)
		}
	}
}

func TestConversationUpdate_bothAvatarsChangedOweOneRelease(t *testing.T) {
	for _, newer := range []string{
		// One file for both.
		`{"avatar_url":"ipfs://QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU","public_avatar_cid":"QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"}`,
		// A file each.
		`{"avatar_url":"ipfs://QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU","public_avatar_cid":"QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"}`,
	} {
		oh.ResetHost()
		edit(t, "VIP", `[{"conversation_type":"GROUP","is_public":1,"join_allowed_tiers":"","avatar_url":"ipfs://QmeCs7hg614XQtizNogYNdpMGSwfjYmjdUiKrz8RRpp5XW","public_avatar_cid":"QmeCs7hg614XQtizNogYNdpMGSwfjYmjdUiKrz8RRpp5XW"}]`,
			newer, oh.TxAuto)

		// MUTATION: a job per avatar — two under the group's one part, and the
		// commit fails on the owed row's key, every time it is sent.
		if jobs := jobsOwed(t); len(jobs) != 1 {
			t.Fatalf("one release for the group; got %v", jobs)
		}
	}
}

func TestConversationUpdate_anEditThatKeepsTheAvatarOwesNoUnpin(t *testing.T) {
	edit(t, "VIP", group("", 0, "ipfs://QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"), `{"name":"New","avatar_url":"ipfs://QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"}`, oh.TxAuto)

	if jobs := jobsOwed(t); len(jobs) != 0 {
		t.Fatalf("an avatar kept is never unpinned; got %v", jobs)
	}
}

func TestConversationUpdate_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	// The caller is no admin any more: the admin gate would refuse it.
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, nameEdit), true, 4, `{"result":{"conversation_id":"conv-1","server_seq":4}}`),
		oh.NothingOwed, group("", 0, ""), `[]`}

	ack := oh.RunMain(t, main, nameEdit)

	// MUTATION: BeginWrite below the gates — an edit that landed is refused,
	// and the client never learns its seq.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestConversationUpdate_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	other := decoded(t, nameEdit)
	other.Changes = map[string]interface{}{"name": "Other"}
	oh.Host.QueryResults = []string{finished, oh.RecordedRow(t, other, true, 4, `{"result":{"server_seq":4}}`)}

	ack := oh.RunMain(t, main, nameEdit)

	// MUTATION: the digest without the changes — another edit under the nonce
	// is answered as done, and never made.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing; got %s", ack)
	}
}

func TestConversationUpdate_aRecordThatCouldNotBeReadIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished}

	ack := oh.RunMain(t, main, nameEdit)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-tell is retryable and writes nothing; got %s", ack)
	}
}

func TestConversationUpdate_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	ack := edit(t, "VIP", group("", 0, ""), `{"name":"New"}`, "")

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed edit is retryable and announces nothing; got %s", ack)
	}
}

func TestConversationUpdate_aRequestWithNoNonceIsRefused(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, group("", 0, ""), `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, `{"conversation_id":"conv-1","updated_at":"`+updatedAt+`","changes":{"name":"New"}}`)

	// MUTATION: the nonce check removed — every edit of the conversation by
	// this caller shares one key, and the second is answered as the first.
	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an edit with no nonce is refused; got %s", ack)
	}
}

func TestConversationUpdate_everyGateStillRefuses(t *testing.T) {
	head := []string{finished, oh.NoRecord}
	for name, c := range map[string]struct {
		changes string
		reads   []string
		want    string
	}{
		"no conversation":     {`{"name":"New"}`, append(head, `[]`), `"NOT_FOUND"`},
		"conversation unread": {`{"name":"New"}`, append(head, ``), `"STORAGE_ERROR"`},
		"not an admin":        {`{"name":"New"}`, append(head, group("", 0, ""), `[]`, groupRow), `"AUTH_FORBIDDEN"`},
		// A row that is not a group is edited by nobody, its own
		// participants included (a DM was that row until DMs left the server).
		"not a group": {`{"name":"New"}`, append(head,
			`[{"conversation_type":"UNKNOWN","is_public":0,"join_allowed_tiers":"","avatar_url":"","public_avatar_cid":""}]`, `[{"c":1}]`), `only_a_group_is_edited`},
		// Typed and bounded before anything is read.
		"a name past its bound":   {`{"name":"` + strings.Repeat("x", oh.GroupNameMaxRunes+1) + `"}`, head, oh.ReasonFieldTooLong},
		"settings past its bound": {`{"settings":"` + strings.Repeat("x", oh.GroupSettingsMaxBytes+1) + `"}`, head, oh.ReasonFieldTooLong},
		"a flag as a string":      {`{"screenshot_block_enabled":"01"}`, head, oh.ReasonFieldType},
		"a name as a number":      {`{"name":7}`, head, oh.ReasonFieldType},
		"free screenshots":        {`{"screenshot_block_enabled":1}`, append(head, group("", 0, ""), `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"FREE"}]}`, groupRow), `"TIER_GATE"`},
		"free background":         {`{"background_id":"aurora"}`, append(head, group("", 0, ""), `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"FREE"}]}`, groupRow), `"TIER_GATE"`},
		"free public":             {`{"name":"New"}`, append(head, group("", 1, ""), `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"FREE"}]}`, groupRow), `"TIER_GATE"`},
		"bad slug":                {`{"slug":"A B"}`, append(head, group("", 0, ""), `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`, groupRow), `"VALIDATION_FAILED"`},
		"taken slug": {`{"slug":"taken-one"}`, append(head, group("", 0, ""), `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`,
			`[{"conversation_id":"conv-9"}]`, groupRow), `slug_taken`},
		// MUTATION: the slug read unchecked (as it was) — a failed read is "free".
		"slug unread":     {`{"slug":"free-one"}`, append(head, group("", 0, ""), `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`, ``), `"STORAGE_ERROR"`},
		"nothing allowed": {`{"last_seq":5}`, append(head, group("", 0, ""), `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`), `"VALIDATION_FAILED"`},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = c.reads
		oh.Host.TxResults = []string{oh.TxAuto}
		ack := oh.RunMain(t, main, `{"conversation_id":"conv-1","updated_at":"`+updatedAt+`","nonce":"n1","base_seq":7,"changes":`+c.changes+`}`)
		// MUTATION: each gate removed in turn.
		if !strings.Contains(ack, c.want) || wroteConversation(t) {
			t.Fatalf("%s: refused %s and nothing written; got %s", name, c.want, ack)
		}
	}
}

// failedAt is a commit the host rolled back at statement i on a constraint.
func failedAt(i int) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "UNIQUE constraint failed", "code": "CONSTRAINT_VIOLATION"}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}

// A group's new avatar file is the group's, claimed in the commit, once for
// both avatars; a file another owner holds fails the commit,
// refused by name — never answered as the tier gate's refusal.
func TestConversationUpdate_anAvatarFileIsTheGroupsAndAnotherOwnersIsRefused(t *testing.T) {
	const cid = "QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"
	const claim = "INSERT INTO avatar_files (cid, owner, size_bytes, charged_to) SELECT ?, ?, ?, ?"
	changes := `{"avatar_url":"ipfs://` + cid + `","public_avatar_cid":"` + cid + `"}`

	edit(t, "VIP", group("", 0, ""), changes, oh.TxAuto)
	ops := oh.CommitWith(t, "UPDATE conversations SET", claim)
	claims, check, bound := 0, -1, -1
	for i, op := range ops {
		if strings.Contains(op.SQL, claim) {
			claims++
			// Charged to the admin who set it, at the size measured.
			if !strings.Contains(fmt.Sprint(op.Args), fmt.Sprintf("%s conversation:conv-1 %d user-1", cid, avatarBytes)) {
				t.Fatalf("claimed for the group, charged to its setter at the measured size; args %v", op.Args)
			}
		}
		if strings.Contains(op.SQL, "AND owner != ?") {
			check = i
		}
		if strings.Contains(op.SQL, "AND charged_to = ?") {
			bound = i
			// Held to the group photos' own bound, not to the storage quota.
			// MUTATION: the bound read from the storage the card shows.
			if strings.Contains(op.SQL, "message_attachments") || strings.Contains(op.SQL, "file_claims") ||
				!strings.Contains(fmt.Sprint(op.Args), fmt.Sprint(float64(oh.GroupAvatarBudgetBytes))) {
				t.Fatalf("the bound is the group photos' budget; %s %v", op.SQL, op.Args)
			}
		}
	}
	// MUTATION: no claim — a member names the file as their own avatar and
	// keeps it pinned; or one claim per column — the same file checked twice.
	if claims != 1 || check < 0 || bound < 0 {
		t.Fatalf("one claim for the one file, its checks and its bound; ops %v", ops)
	}
	// One measurement for the one file.
	if len(oh.StorageStatCalls) != 1 || oh.StorageStatCalls[0] != cid {
		t.Fatalf("the new file is measured once: %v", oh.StorageStatCalls)
	}

	// MUTATION: Taken left out — the failure answered as a storage error,
	// retried for ever; or as TIER_GATE, another fact's name.
	ack := editThen(t, "VIP", group("", 0, ""), changes, failedAt(check), nil, []string{groupRow})
	if !strings.Contains(ack, "avatar_not_owned") || !strings.Contains(ack, `"retryable":false`) ||
		!strings.Contains(ack, `"restore"`) {
		t.Fatalf("refused by name, for good; got %s", ack)
	}
	// MUTATION: the bound's statement answered as the file being another's,
	// or as a plan's limit.
	ack = editThen(t, "VIP", group("", 0, ""), changes, failedAt(bound), nil, []string{groupRow})
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.ReasonGroupPhotoLimit) ||
		!strings.Contains(ack, `"retryable":false`) || !strings.Contains(ack, `"restore"`) {
		t.Fatalf("past the group photos' bound is refused by name, for good, the group handed back; got %s", ack)
	}
}

// A group's new avatar is measured before the commit:
// larger than an avatar at its cap, sealed, or never uploaded here, is refused
// for good with the group handed back; not yet visible, or a failed stat, is
// retried; nothing is committed in any of them.
func TestConversationUpdate_sv1_aNewAvatarIsMeasuredBeforeTheCommit(t *testing.T) {
	const cid = "QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"
	changes := `{"avatar_url":"ipfs://` + cid + `"}`
	defer func() { statOverride = nil }()
	for name, c := range map[string]struct {
		script    func()
		want      string
		retryable bool
	}{
		"larger than an avatar": {func() { oh.StoredAs(cid, oh.AvatarMaxSealedBytes()+1) }, `"reason":"stored_too_large"`, false},
		"never uploaded":        {func() { oh.StatRefusedAs(cid, "FORBIDDEN") }, `"reason":"file_not_stored"`, false},
		"just pinned":           {func() { oh.StatRefusedAs(cid, "CONTENT_NOT_YET_VISIBLE") }, `"reason":"stored_object_not_visible"`, true},
		"not visible yet":       {func() { oh.StatRefusedAs(cid, "NOT_FOUND") }, `"reason":"stored_object_not_visible"`, true},
		"the stat failed":       {func() {}, `"STORAGE_ERROR"`, true},
	} {
		statOverride = c.script
		ack := editThen(t, "VIP", group("", 0, ""), changes, "", nil, []string{groupRow})
		if !strings.Contains(ack, c.want) || !strings.Contains(ack, fmt.Sprintf(`"retryable":%v`, c.retryable)) {
			t.Fatalf("%s: answered %s (retryable %v); got %s", name, c.want, c.retryable, ack)
		}
		if !c.retryable && !strings.Contains(ack, `"restore"`) {
			t.Fatalf("%s: a final refusal hands the group back; got %s", name, ack)
		}
		// MUTATION: the stat's answer ignored — the file claimed unmeasured.
		if wroteConversation(t) {
			t.Fatalf("%s: nothing is committed", name)
		}
	}
	// At the cap exactly, it passes.
	statOverride = func() { oh.StoredAs(cid, oh.AvatarMaxSealedBytes()) }
	edit(t, "VIP", group("", 0, ""), changes, oh.TxAuto)
	if !wroteConversation(t) {
		t.Fatal("an avatar at the cap is set")
	}
}

// A file the group shows already is neither measured again nor charged again:
// its claim stands as it was set.
func TestConversationUpdate_sv1_anAvatarTheGroupShowsIsNotMeasuredAgain(t *testing.T) {
	const shown = "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"
	defer func() { statOverride = nil }()
	statOverride = func() {}
	edit(t, "VIP", group("", 0, "ipfs://"+shown), `{"name":"New","public_avatar_cid":"`+shown+`"}`, oh.TxAuto)
	if len(oh.StorageStatCalls) != 0 {
		t.Fatalf("a shown file is not measured: %v", oh.StorageStatCalls)
	}
	for _, op := range oh.CommitWith(t, "UPDATE conversations SET") {
		if strings.Contains(op.SQL, "charged_to") {
			t.Fatalf("a shown file is not charged again: %s", op.SQL)
		}
	}
}

// A room is edited by room.update. conversation.update on a room's
// conversation id is refused for good whoever asks — a demoted admin, a plain
// member, even a group admin (the clients write to the GROUP's id) — before any
// participant or admin read, and writes nothing.
func TestConversationUpdate_aRoomIsNeverEditedHere(t *testing.T) {
	room := `[{"conversation_type":"CHANNEL","is_public":0,"join_allowed_tiers":"","avatar_url":"","public_avatar_cid":""}]`
	for name, standing := range map[string]string{
		"a member demoted in the group, with a stale ADMIN room row": `[{"role":"ADMIN"}]`,
		"a plain member of the room":                                 `[{"c":1}]`,
		"an admin of the group":                                      `[{"role":"ADMIN"}]`,
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{finished, oh.NoRecord, room, standing}
		oh.Host.TxResults = []string{oh.TxAuto}

		ack := oh.RunMain(t, main, `{"conversation_id":"room-conv","updated_at":"`+updatedAt+
			`","nonce":"n1","base_seq":7,"changes":{"name":"Hijacked","slug":"hijacked","settings":"{}"}}`)

		// MUTATION: the CHANNEL refusal removed — the participant gate lets any
		// member of the room edit it.
		if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, "room_edited_by_room_update") ||
			wroteConversation(t) || oh.Wrote() {
			t.Fatalf("%s: refused for good, nothing written; got %s", name, ack)
		}
		if len(oh.Host.Queries) != 3 {
			t.Fatalf("%s: refused before any membership read; queries %v", name, oh.Host.Queries)
		}
	}
}

// An edit is taken only from a device that knew the last
// change of each field it sets, and records itself as that change — per
// field, so another admin's edit of another field never refuses it.
func TestConversationUpdate_isJudgedPerFieldByWhatItsDeviceKnewAndRecordsItself(t *testing.T) {
	edit(t, "VIP", group("", 0, ""), `{"description":"About","name":"New"}`, oh.TxAuto)

	ops := oh.CommitWith(t, "UPDATE conversations SET", "INSERT INTO state_decisions")
	// MUTATION: the decision guard dropped, its fields not the edit's (in the
	// columns' order), or its base not the request's.
	if bad := oh.DecidedBy(ops, "user-1", "conversation/conv-1", "conversation", "", []string{"name", "description"}, 7); bad != "" {
		t.Fatal(bad)
	}
	// MUTATION: the tier gates' guard lost when the decision joined it.
	if sql := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(sql, "COALESCE(join_allowed_tiers, '') = ?") {
		t.Fatalf("the edit is still guarded on what the tier gates judged: %s", sql)
	}
}

// Seen on a phone: a stale edit's refusal hands the device
// the group as the server holds it — the whole row, as the conversation.updated
// its apply reads, stamped with the topic's tip — because the newer edit's
// event may already sit on the device under its own pending value, at the
// event's seq. The row is SELECTed in the stale branch only; what it reads is
// executed by tests/specs/conversation-update-sql.test.ts.
func TestConversationUpdate_aStaleRefusalCarriesTheGroupAsItStands(t *testing.T) {
	edit(t, "VIP", group("", 0, ""), `{"name":"New"}`, oh.TxAuto)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: RefusalOr kept (restore: null) — the phone keeps its refused
	// name over the other admin's, for good.
	if !strings.Contains(record, oh.ConversationJSON("c")) ||
		!strings.Contains(record, "FROM conversations c WHERE c.conversation_id = ?") ||
		!strings.Contains(oh.ArgsOf(ops, "INSERT INTO idempotency_log"), "conversation.updated") {
		t.Fatalf("the stale refusal carries the group as conversation.updated; record %s", record)
	}
	// MUTATION: stamped with the refusal's own server_seq (or none, which the
	// apply reads as that) — a later edit of another field the device already
	// applied under its pending value would out-seq the restore.
	if !strings.Contains(record, `'$.server_seq',
		         COALESCE((SELECT next_seq FROM event_seq WHERE topic = ?), 0)`) {
		t.Fatalf("the restored group is stamped with the conversation topic's tip; record %s", record)
	}
}

func TestConversationUpdate_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, group("", 0, ""), `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, strings.Replace(nameEdit, `"base_seq":7,`, "", 1))

	// MUTATION: an absent base_seq taken as 0.
	if !strings.Contains(ack, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an edit without base_seq is refused and writes nothing; got %s", ack)
	}
}

// A group's type, its end and its
// size are not edited. Each is refused BY NAME, whole, whoever asks and before
// the caller is even resolved — never skipped while the rest of the patch lands.
func TestConversationUpdate_refusesWhatIsNeverEditedByName(t *testing.T) {
	for column, reason := range map[string]string{
		"is_public":        "group_type_is_fixed",
		"status":           "status_is_not_updated_here",
		"max_participants": "max_participants_is_not_updated_here",
	} {
		for name, changes := range map[string]string{
			"alone":                   `{"` + column + `":1}`,
			"beside a legitimate one": `{"name":"New","` + column + `":1}`,
		} {
			// The OWNER asks (user-1 made the group): the rule holds for the owner too.
			ack := edit(t, "VIP", group("", 0, ""), changes, oh.TxAuto)

			// MUTATION: the column back in `columns` or the refusal removed — the
			// patch lands without it, or with it.
			if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, reason) ||
				strings.Contains(ack, `"retryable":true`) || wroteConversation(t) || oh.Wrote() {
				t.Fatalf("%s %s: refused by name, whole, nothing written; got %s", column, name, ack)
			}
		}
	}
}

func TestConversationUpdate_theRefusalComesBeforeAuth(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = ""
	ack := oh.RunMain(t, main, `{"conversation_id":"conv-1","updated_at":"`+updatedAt+`","changes":{"is_public":1}}`)
	if !strings.Contains(ack, "group_type_is_fixed") {
		t.Fatalf("the request is refused for what it names, not for who sends it; got %s", ack)
	}
}

func TestConversationUpdate_isPublicIsNotAColumnOfTheSparseSet(t *testing.T) {
	for _, c := range columns {
		for _, never := range []string{"is_public", "status", "max_participants", "crypto_model"} {
			// MUTATION: one of them added back to the allowlist.
			if c == never {
				t.Fatalf("%s must not be patchable", never)
			}
		}
	}
}

func TestConversationUpdate_whoMayJoinIsTheOwnersAlone(t *testing.T) {
	// user-1 is an ADMIN of a group user-9 made. The owner gate comes before the
	// tier read: the read after the role is the group the refusal sends back.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, groupBy("user-9", "", 1, ""), `[{"role":"ADMIN"}]`, groupRow}
	oh.Host.TxResults = []string{oh.TxAuto}
	ack := oh.RunMain(t, main,
		`{"conversation_id":"conv-1","updated_at":"`+updatedAt+`","nonce":"n1","base_seq":7,"changes":{"join_allowed_tiers":"VIP"}}`)

	// MUTATION: the owner check removed — an admin sets who may join.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || !strings.Contains(ack, "OWNER") || wroteConversation(t) || oh.Wrote() {
		t.Fatalf("an admin may not set the join list; ack was %s", ack)
	}
}

func TestConversationUpdate_anAdminStillEditsTheRestOfAGroupItDidNotMake(t *testing.T) {
	edit(t, "VIP", groupBy("user-9", "", 0, ""), `{"name":"New","description":"About"}`, oh.TxAuto)
	if _, ok := theEdit(t); !ok {
		t.Fatalf("the owner-only rule is for the join list alone; writes were %v", statements(t))
	}
}

func TestConversationUpdate_theOwnerSetsWhoMayJoin(t *testing.T) {
	edit(t, "VIP", groupBy("user-1", "", 1, ""), `{"join_allowed_tiers":"VIP"}`, oh.TxAuto)
	if _, ok := theEdit(t); !ok {
		t.Fatalf("the owner sets the join list; writes were %v", statements(t))
	}
}

func TestConversationUpdate_aSlugTakenAtTheCommitIsRefusedByName(t *testing.T) {
	// The row's own statement breaks the slug's unique index: another
	// group took the slug between the read and the commit.
	edit(t, "VIP", group("", 0, ""), `{"slug":"free-one"}`, oh.TxAuto, `[]`, oh.NameFreeRows)
	row := -1
	for i, op := range oh.CommitWith(t, "UPDATE conversations SET") {
		if strings.Contains(op.SQL, "UPDATE conversations SET") {
			row = i
		}
	}
	ack := editThen(t, "VIP", group("", 0, ""), `{"slug":"free-one"}`, failedAt(row), []string{`[]`, oh.NameFreeRows}, []string{groupRow})

	// MUTATION: Taken(0) false — the generic CONFLICT `taken`, which the client
	// cannot tell from another conflict.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "slug_taken") || strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("a slug taken at the commit is CONFLICT slug_taken, for good; got %s", ack)
	}
	// The group comes back with the refusal: the row as the
	// server holds it, stamped with the topic's tip, for the device to lay over
	// the link it showed.
	// MUTATION: refusedWithGroup answering without the restore — the device keeps
	// the slug it refused.
	for _, frag := range []string{`"topic":"conversation/conv-1"`, `"server_seq":9`, `"type":"conversation.updated"`, `"name":"Old"`} {
		if !strings.Contains(ack, frag) {
			t.Fatalf("the refusal carries the group (%s); got %s", frag, ack)
		}
	}
}

func TestConversationUpdate_aCallerWhoLeftIsRefusedWithoutTheGroup(t *testing.T) {
	// The restore read finds no row for a caller no longer in the group: told
	// no, and given nothing of it.
	ack := edit(t, "VIP", group("", 0, ""), `{"slug":"taken-one"}`, oh.TxAuto,
		`[{"conversation_id":"conv-9"}]`, `[]`)

	// MUTATION: the participant condition of the restore read dropped.
	if !strings.Contains(ack, "slug_taken") || strings.Contains(ack, `"restore"`) {
		t.Fatalf("a refusal to someone outside the group carries no group; got %s", ack)
	}
}

// The caller is still an owner or admin of the group as the
// commit starts — a demotion landing after the read edits nothing — refused by
// name with the group sent back (executed in tests/specs/conversation-update-sql.test.ts).
func TestConversationUpdate_b6_theCallersRoleIsInTheCommitsGuard(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, group("", 0, ""), `[{"role":"ADMIN"}]`, `{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`, oh.NothingOwed}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, `{"conversation_id":"conv-1","updated_at":"`+updatedAt+`","nonce":"n1","base_seq":7,"changes":{"name":"New"}}`)

	ops := oh.CommitWith(t, "UPDATE conversations SET")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the role left out of the guard — the read is the only gate.
	if !strings.Contains(oh.GuardOf(ops), "gr.role IN ('OWNER', 'ADMIN')") || !strings.Contains(record, "'not_an_admin'") {
		t.Fatalf("the guard asks the caller's role and names its miss: %s", record)
	}
}

// A flag is on or off and nothing else. "01" read as off at the
// screenshot gate and was stored as 1 by the column's affinity: a FREE admin
// turned the paid protection on.
func TestConversationUpdate_U2_aFlagThatIsNotOnOrOffIsRefusedBeforeAnyGate(t *testing.T) {
	for _, flag := range []string{"screenshot_block_enabled", "member_list_hidden"} {
		for _, v := range []string{`"01"`, `"1.0"`, `"true"`, `2`, `null`} {
			oh.ResetHost()
			oh.Host.CallerJWT = "wallet-1"
			ack := oh.RunMain(t, main, `{"conversation_id":"conv-1","updated_at":"`+updatedAt+
				`","nonce":"n1","base_seq":7,"changes":{"`+flag+`":`+v+`}}`)
			// MUTATION: isTruthy back — the gate reads "01" as off.
			// (The reason names the field's fault, B-9: field_type or invalid_value.)
			if !strings.Contains(ack, `"code":"VALIDATION_FAILED"`) || !strings.Contains(ack, `"field":"`+flag+`"`) || wroteConversation(t) {
				t.Fatalf("%s=%s: refused by name, nothing written; got %s", flag, v, ack)
			}
		}
	}
}

// A tier that could not be read is TIER_READ_FAILED, retryable, and writes
// nothing: never FREE, which refused a paid admin's edit TIER_GATE for good.
func TestConversationUpdate_aFailedTierReadIsRetryableNeverFree(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, group("", 0, ""), `[{"role":"ADMIN"}]`,
		`{"rows":[]}`, `{"rows":[],"error":"no such table: tier_overrides"}`}
	ack := oh.RunMain(t, main,
		`{"conversation_id":"conv-1","updated_at":"`+updatedAt+`","nonce":"n1","base_seq":7,"changes":{"screenshot_block_enabled":1}}`)
	// MUTATION: the failed read resolved to FREE — TIER_GATE, for good.
	if !strings.Contains(ack, `"TIER_READ_FAILED"`) || !strings.Contains(ack, `"retryable":true`) || oh.Wrote() {
		t.Fatalf("TIER_READ_FAILED, retryable, nothing written; got %s", ack)
	}
}

// No wallet in the code. A held slug is refused with the group sent
// back; a slug granted to the caller's wallet is set, its grant consumed in the
// edit's commit; a hold or a spent grant meeting the commit fails it at the
// claim, by name, with the group sent back; the group's own slug sent again is
// not judged.
func TestConversationUpdate_aHeldSlugIsRefused_aGrantedOneSetAndItsGrantConsumed(t *testing.T) {
	ack := edit(t, "VIP", group("", 0, ""), `{"slug":"held-one"}`, oh.TxAuto, `[]`, oh.NameHeldRows, groupRow)
	// MUTATION: the hold ignored — an admin renames the group's link to a held slug.
	if !strings.Contains(ack, "slug_reserved") || !strings.Contains(ack, `"restore"`) {
		t.Fatalf("a held slug is refused with the group sent back; got %s", ack)
	}
	if len(oh.WriteTxs(t)) != 0 {
		t.Fatalf("nothing is written for a held slug")
	}

	ack = edit(t, "VIP", group("", 0, ""), `{"slug":"held-slug"}`, oh.TxAuto, `[]`, oh.NameGrantedRows)
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a granted reserved slug is set; got %s", ack)
	}
	ops := oh.CommitWith(t, "UPDATE conversations SET", "DELETE FROM reserved_name_grants", "INSERT INTO held_names")
	// MUTATION: the grant not consumed.
	if args := oh.ArgsOf(ops, "DELETE FROM reserved_name_grants"); !strings.Contains(args, "held-slug slug user-1") {
		t.Fatalf("the caller's slug grant is consumed in the commit; got %s", args)
	}
	at := -1
	for i, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO held_names") {
			at = i
		}
	}
	ack = editThen(t, "VIP", group("", 0, ""), `{"slug":"held-slug"}`, failedAt(at), []string{`[]`, oh.NameGrantedRows}, []string{groupRow})
	if !strings.Contains(ack, `"name_reserved"`) || !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || !strings.Contains(ack, `"restore"`) {
		t.Fatalf("a grant spent since the read fails the commit by name, the group sent back; got %s", ack)
	}
}

func TestConversationUpdate_theGroupsOwnSlugSentAgainIsNotJudged(t *testing.T) {
	own := `[{"conversation_type":"GROUP","created_by":"user-1","is_public":1,"join_allowed_tiers":"","avatar_url":"","public_avatar_cid":"","slug":"held-slug"}]`
	ack := edit(t, "VIP", own, `{"slug":"held-slug","name":"New"}`, oh.TxAuto, `[{"conversation_id":"conv-1"}]`)
	// MUTATION: the claim made for a slug the group holds — its own reserved
	// slug, given by a grant long spent, refused on an unrelated edit.
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("the group keeps its own slug; got %s", ack)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "held_names") {
			t.Fatalf("its own slug is not judged: %+v", q)
		}
	}
	if strings.Contains(oh.SQLOf(oh.CommitWith(t, "UPDATE conversations SET"), "INSERT INTO held_names"), "held_names") {
		t.Fatal("no claim for a slug the group holds")
	}
}
