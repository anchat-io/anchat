//go:build !wasip1

// conversation.create-group runs once, however often the outbox sends it:
// one commit holds the group, its
// owner, its genesis, its event, the copy it owes and its record; a request
// found recorded is answered as it was. A group is born with its creator alone: the members chosen with it are its first admission,
// participant-add's to decide, and a request that names any is refused.
//
// The cryptographic bargain is decided at birth (migration 0050).
//
// A public group keeps an archive every member can read, including what was
// said before they joined; everything else keeps forward secrecy. The value is
// written by the statement that creates the conversation and never again, which
// is what makes it safe to read later as the authority on history.
//
// RULE FOR THIS FILE: every assertion traces to those contracts. The SQL that
// decides something — the copies' audience, the slug's claim — is executed in
// tests/specs/conversation-create-group-sql.test.ts.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const createdAt = "2026-09-23T10:00:00.000Z"

var (
	creator = oh.NewTestGroupAccount("user-1", 1)
	genesis = oh.SignTestGroupLink("conv-1", nil, creator, createdAt, creator)
)

// genesisFields is the signed genesis as create-group carries it.
func genesisFields(l oh.TestGroupLink) string {
	blob, _ := json.Marshal(l.Link.LinkBlob)
	return `"genesis_link_blob":` + string(blob) + `,"genesis_author_sig":"` + l.Link.AuthorSig + `"`
}

// The guard's one read: no link before genesis, and the creator's key.
func guardReads() []string { return []string{oh.GuardReads(nil, creator)} }

func createBody(isPublic int, slug string) string {
	s := ""
	if slug != "" {
		s = `,"slug":"` + slug + `","join_allowed_tiers":""`
	}
	return `{"conversation_id":"conv-1","name":"G","creator_id":"user-1",` +
		`"created_at":"` + createdAt + `",` + genesisFields(genesis) + `,"is_public":` + itoa(isPublic) + s + `}`
}

func itoa(n int) string {
	if n == 1 {
		return "1"
	}
	return "0"
}

// conversationInsertArgs returns the args of the INSERT INTO conversations.
func conversationInsertArgs(t *testing.T) string {
	t.Helper()
	return oh.ArgsOf(oh.CommitWith(t, "INSERT INTO conversations"), "INSERT INTO conversations")
}

// created: the group's commit was sent at all.
func created(t *testing.T) bool {
	for _, raw := range oh.WriteTxs(t) {
		if strings.Contains(raw, "INSERT INTO conversations") {
			return true
		}
	}
	return false
}

const finished = `[{"user_id":"user-1","is_active":1}]`

// vip and free are the tier reads ResolveTier makes: the profile, then the
// subscription.
var (
	vip  = []string{`{"rows":[]}`, `{"rows":[{"tier":"VIP"}]}`}
	free = []string{`{"rows":[]}`, `{"rows":[]}`}
)

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// withMembers is the public create body inviting `ids`.
func withMembers(ids ...string) string {
	raw, _ := json.Marshal(ids)
	return strings.Replace(createBody(1, "a-group"), `"is_public":1`, `"is_public":1,"member_ids":`+string(raw), 1)
}

// run sends `body` from user-1 with `reads` after the caller and the record
// read (none recorded), the genesis guard's reads, the commit answered `tx`
// (none: it fails) and nothing owed after it.
// budget: the creation budget's commit, which spends one (AckGroupCreateBudgetSpent).
const budget = oh.TxAuto

func run(t *testing.T, body string, reads []string, tx ...string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	oh.Host.QueryResults = append(append([]string{finished, oh.NoRecord}, withReservation(body, reads)...), oh.NothingOwed)
	oh.Host.BatchResults = guardReads()
	// The creation budget's commit first (AckGroupCreateBudgetSpent), then the creation's.
	oh.Host.TxResults = append([]string{budget}, tx...)
	storedAvatars(body)
	return oh.RunMain(t, main, body)
}

// withReservation is `reads` and, for a body that names a slug, the slug's
// reservation read: neither held nor granted.
func withReservation(body string, reads []string) []string {
	return withReservationAs(body, reads, oh.NameFreeRows)
}

func withReservationAs(body string, reads []string, reservation string) []string {
	var req struct {
		Slug string `json:"slug"`
	}
	_ = json.Unmarshal([]byte(body), &req)
	out := append([]string{}, reads...)
	if req.Slug != "" {
		out = append(out, reservation)
	}
	return out
}

// avatarBytes is the stored size of a test's avatar: an honest one, within
// the cap.
const avatarBytes = 180_000

// storedAvatars scripts storage_stat measuring each avatar file `body` names
// at avatarBytes, unless statOverride scripts the stat itself.
func storedAvatars(body string) {
	if statOverride != nil {
		statOverride()
		return
	}
	var req struct {
		AvatarURL       string `json:"avatar_url"`
		PublicAvatarCID string `json:"public_avatar_cid"`
	}
	_ = json.Unmarshal([]byte(body), &req)
	for _, v := range []string{req.AvatarURL, req.PublicAvatarCID} {
		if cid := oh.AvatarCID(v); cid != "" {
			oh.StoredAs(cid, avatarBytes)
		}
	}
}

// statOverride, when set, scripts storage_stat in place of storedAvatars.
var statOverride func()

// public is the reads of a VIP creator's public group past every gate.
func public() []string { return append([]string{}, vip...) }

func TestCreateGroup_isOneCommitAnsweredAtItsRecordedSeq(t *testing.T) {
	ack := run(t, createBody(1, "a-group"), public(), oh.TxAuto)

	// MUTATION: any part — the group, its owner, its genesis, its event, the
	// feed copy, the record — outside the commit: a failure in between leaves a
	// group half-made, or made and untold, and its retry, answered from its
	// record, never finishes it.
	ops := oh.CommitWith(t, "INSERT INTO conversations", "UPDATE conversations SET slug", "'OWNER', 'ACCEPTED'",
		"INSERT INTO group_state_links", "INSERT INTO events", "INSERT INTO fanout_owed",
		"INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("conversation.create-group", "user-1", "conv-1")) {
		t.Fatalf("the record is the caller's own key for this group; got %s", got)
	}
	// MUTATION: the digest taken of a part of the request — another group
	// under this id (another name, another genesis) answered as this one.
	digest, _ := oh.RequestDigest(decoded(t, createBody(1, "a-group")))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, digest) {
		t.Fatalf("the record holds the digest of the request as decoded; got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) || !strings.Contains(ack, `"conversation_id":"conv-1"`) {
		t.Fatalf("the group is answered at the seq its record holds; got %s", ack)
	}
	// The home wake is a fanout_owed row of its own: the feed copies are told
	// apart by their statement, so a commit holding only the home wake does
	// not pass.
	if !strings.Contains(oh.ArgsOf(ops, "conversation_participants fp"), "conversation.created") {
		t.Fatalf("the feed copies are owed in the commit; ops %v", ops)
	}
	if !oh.HomeWakeOwed(ops, "conversation/conv-1") {
		t.Fatalf("the commit owes the group's topic its wake; ops %v", ops)
	}
	// MUTATION: the group read back after the commit for its announcement.
	// (Six reads: the caller, the record, two of the tier, the slug's
	// reservation, and what the commit owes.)
	if len(oh.Host.Queries) != 6 {
		t.Fatalf("nothing is read after the commit but what it owes; queries %v", oh.Host.Queries)
	}
}

// The owner's row records the seq the group is announced at.
func TestCreateGroup_theOwnerRowRecordsTheSeqItIsAnnouncedAt(t *testing.T) {
	run(t, createBody(1, "a-group"), public(), oh.TxAuto)

	ops := oh.CommitWith(t, "'OWNER', 'ACCEPTED'")
	// MUTATION: the row stamped with nothing, or with another topic's seq.
	oh.AssertRowSeqStamped(t, ops, "'OWNER', 'ACCEPTED'", "conversation/conv-1")
}

// The id is the client's. Inserted DO
// NOTHING, the owner row after it made the caller OWNER of someone else's
// group, and a DM's id let its creator add anyone to that DM.
func TestCreateGroup_insertsTheClientsIdPlainly(t *testing.T) {
	run(t, createBody(1, "a-group"), public(), oh.TxAuto)

	ops := oh.CommitWith(t, "INSERT INTO conversations")
	// MUTATION: ON CONFLICT DO NOTHING back on any of them.
	for _, f := range []string{"INSERT INTO conversations", "'OWNER', 'ACCEPTED'", "INSERT INTO group_state_links"} {
		if sql := oh.SQLOf(ops, f); strings.Contains(sql, "ON CONFLICT") {
			t.Fatalf("an id the client chose is inserted plainly: %s", sql)
		}
	}
}

func TestCreateGroup_anIdAnotherRowHoldsIsRefusedTaken(t *testing.T) {
	run(t, createBody(1, "a-group"), public(), oh.TxAuto)
	at := indexOf(oh.CommitWith(t, "INSERT INTO conversations"), "INSERT INTO conversations")

	ack := run(t, createBody(1, "a-group"), public(), constraintAt(at))

	// MUTATION: the constraint on the id answered as the slug's, or as done.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, `"taken"`) || strings.Contains(ack, "slug") ||
		strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("an id another row holds is refused CONFLICT taken and announces nothing; got %s", ack)
	}
}

// A slug race: two groups past the gates with one slug. The unique index takes
// one; the other is refused as the gate refuses a taken slug — never "taken",
// the answer of an id another row holds, which the creator could do nothing
// about.
func TestCreateGroup_aSlugAnotherLiveGroupHoldsIsRefusedAsTaken(t *testing.T) {
	body := createBody(1, "a-group")
	run(t, body, vip, oh.TxAuto)
	ops := oh.CommitWith(t, "UPDATE conversations SET slug")
	at := indexOf(ops, "UPDATE conversations SET slug")
	if got := oh.ArgsOf(ops, "UPDATE conversations SET slug"); !strings.Contains(got, "a-group") {
		t.Fatalf("the slug is claimed by its own statement; got %s", got)
	}

	ack := run(t, body, vip, constraintAt(at))

	// MUTATION: the slug claimed inside the conversation's insert, where its
	// constraint cannot be told from the id's; Taken removed, or keyed on the
	// conversation's insert — the race answers "taken", or the id's conflict
	// answers "slug already taken".
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "slug already taken") ||
		strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a taken slug is refused as the gate refused it; got %s", ack)
	}
}

// A group is born with its creator alone. A request that names
// members is refused before anything is read or written — never created with
// the members dropped, which would leave the creator believing they were
// invited — and that holds for an empty id or the creator named among them.
func TestCreateGroup_bug1087_aRequestNamingMembersIsRefusedAndCreatesNothing(t *testing.T) {
	for _, members := range [][]string{{"user-2"}, {"user-1"}, {"user-2", "user-3", "user-2"}} {
		ack := run(t, withMembers(members...), public(), oh.TxAuto)

		// MUTATION: the member_ids check removed — the group is created and the
		// members it named are dropped without a word.
		if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, "member_ids is not accepted") ||
			strings.Contains(ack, `"retryable":true`) || created(t) || len(oh.Host.Queries) != 0 {
			t.Fatalf("%v: refused for good, before any read, and nothing created; got %s", members, ack)
		}
	}
}

// The commit invites nobody, owes no invitation push and has no
// guard — there is no invitee whose block could refuse it; who may be invited
// is participant-add's question, asked of the group's first admission.
func TestCreateGroup_bug1087_theCommitInvitesNobodyAndIsUnguarded(t *testing.T) {
	ack := run(t, createBody(1, "a-group"), public(), oh.TxAuto)

	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("created; got %s", ack)
	}
	ops := oh.CommitWith(t, "INSERT INTO conversations", "INSERT INTO idempotency_log")
	for _, op := range ops {
		// MUTATION: the invitation insert or the push trigger put back.
		if strings.Contains(op.SQL, "'MEMBER', 'PENDING'") || strings.Contains(op.SQL, "requests:invite") ||
			strings.Contains(oh.ArgsOf([]oh.TxOp{op}, "fanout_owed"), "participants.added") {
			t.Fatalf("the creation invites nobody: %s", op.SQL)
		}
	}
	// MUTATION: the invitee guard put back on the record.
	if record := oh.SQLOf(ops, "INSERT INTO idempotency_log"); strings.Contains(record, "user_blocks") ||
		strings.Contains(record, "group_blocks") {
		t.Fatalf("the creation is not guarded on anyone's block: %s", record)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "user_blocks") || strings.Contains(q.Query, "group_blocks") {
			t.Fatalf("no block is read: %s", q.Query)
		}
	}
}

func TestCreateGroup_owesTheCreatorsFeedAndNoPushTrigger(t *testing.T) {
	run(t, createBody(1, "a-group"), public(), oh.TxAuto)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed")
	feeds := ""
	for _, op := range ops {
		// The home wake is owed in the same commit, under the same event type;
		// it is not a feed copy.
		if !strings.Contains(op.SQL, "INSERT INTO fanout_owed") || strings.Contains(op.SQL, "SELECT ?, ?, ?, 'wake'") {
			continue
		}
		args := oh.ArgsOf([]oh.TxOp{op}, "fanout_owed")
		if strings.Contains(args, "conversation.created") {
			feeds = op.SQL
		}
		// MUTATION: an invitation push owed by a creation that invites nobody.
		if strings.Contains(args, "participants.added") {
			t.Fatalf("no push trigger: %s", args)
		}
	}
	// MUTATION: the feed a list read before the commit, or the payload built
	// in Go — a column it forgets is one the creator's other devices never get.
	if !strings.Contains(feeds, "conversation_participants fp") || !strings.Contains(feeds, "c.crypto_model") {
		t.Fatalf("the participants' feeds are owed the group as written: %s", feeds)
	}
}

func TestCreateGroup_publicGroupIsBornArchived(t *testing.T) {
	run(t, createBody(1, "a-group"), vip, oh.TxAuto)

	// A public group is the one surface that promises permanent history, so it
	// is the one that must carry the archive model from its first row.
	// MUTATION: the model left to the column's default ('sender-keys'), which
	// the schema's trigger refuses (migration 0212).
	ops := oh.CommitWith(t, "INSERT INTO conversations")
	if sql := oh.SQLOf(ops, "INSERT INTO conversations"); !strings.Contains(sql, "'archive'") ||
		strings.Contains(conversationInsertArgs(t), "sender-keys") {
		t.Fatalf("a public group must be created with crypto_model 'archive'; got %s", sql)
	}
	// The one commit has no guard left: the Free tier's one private group was
	// the only thing it held.
	if oh.GuardOf(ops) != "" && strings.Contains(oh.GuardOf(ops), "is_public = 0") {
		t.Fatalf("no private-group quota is asked of the server any more: %s", oh.GuardOf(ops))
	}
}

// A private group is refused by name, for good, before anything is read: its
// record is not even begun, and nothing is written (migration 0212).
func TestCreateGroup_aPrivateGroupIsRefusedByNameAndNothingIsRead(t *testing.T) {
	for _, tier := range [][]string{vip, free} {
		ack := run(t, createBody(0, ""), tier, oh.TxAuto)

		// MUTATION: the refusal removed - a private group created, the very
		// thing the server no longer holds.
		if !strings.Contains(ack, `"code":"`+oh.PrivateGroupNotOnServer+`"`) || !strings.Contains(ack, `"retryable":false`) ||
			created(t) || len(oh.Host.Queries) != 0 {
			t.Fatalf("a private group is refused for good, by name, before any read; got %s", ack)
		}
	}
}

// A FREE creator's retry of the one private group the tier allows is answered
// as it was — read after the gate, the gate refused it TIER_GATE: the group it
// created is the one that fills the quota.
func TestCreateGroup_aRequestMadeAlreadyIsAnsweredBeforeTheTierGate(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	body := createBody(1, "a-group")
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, body), true, 4, `{"result":{"conversation_id":"conv-1","server_seq":4}}`),
		oh.NothingOwed,
		`[]`, `[]`, // were the tier gate read: FREE, and a public group refused
	}

	ack := oh.RunMain(t, main, body)

	// MUTATION: the record read removed, or put back after the tier gate.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) || strings.Contains(ack, "TIER_GATE") {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestCreateGroup_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	other := decoded(t, createBody(1, "a-group"))
	other.Name = "Another"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, other, true, 4, `{"result":{"conversation_id":"conv-1","server_seq":4}}`)}
	oh.Host.QueryResults = append(append(oh.Host.QueryResults, public()...), oh.NameFreeRows, oh.NothingOwed) // the rest would create
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	ack := oh.RunMain(t, main, createBody(1, "a-group"))

	// MUTATION: BeginWrite's answer not heeded — the CONFLICT said, and the
	// group created anyway under a key another request holds.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing; got %s", ack)
	}
}

func TestCreateGroup_aRecordReadThatFailedIsRetryableAndCreatesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	// The record read fails; every read after it answers, so only failing
	// closed stops the creation.
	oh.Host.QueryResults = append(append([]string{finished, ``}, public()...), oh.NothingOwed)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	ack := oh.RunMain(t, main, createBody(1, "a-group"))

	// MUTATION: BeginWrite's answer not heeded — a failed read taken for "not
	// made", and the group created again.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-tell is retryable and creates nothing; got %s", ack)
	}
}

func TestCreateGroup_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	ack := run(t, createBody(1, "a-group"), public()) // no transaction answer: the commit fails

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit is refused retryably and wakes nobody; got %s", ack)
	}
}

func TestCreateGroup_aGenesisNoMemberAcceptsCreatesNothing(t *testing.T) {
	// A group born with an unverifiable genesis can never be given
	// a chain. Refused, and the group with it.
	other := oh.NewTestGroupAccount("user-9", 9)
	forged := oh.SignTestGroupLink("conv-1", nil, creator, createdAt, other)

	ack := run(t, `{"conversation_id":"conv-1","name":"G","creator_id":"user-1",`+
		`"created_at":"`+createdAt+`",`+genesisFields(forged)+`,"is_public":1,"slug":"a-group"}`, public(), oh.TxAuto)

	// MUTATION: the guard removed.
	if !strings.Contains(ack, `"`+oh.ChainLinkRefused+`"`) || !strings.Contains(ack, oh.LinkRefusedAuthorNotMember) {
		t.Fatalf("a genesis no member accepts is refused, with its reason; got %s", ack)
	}
	if created(t) {
		t.Fatal("nothing may be created")
	}
}

// A Premium member once could create a VIP-only group — one
// they could not themselves have asked to join.
func createAs(t *testing.T, tier, joinTiers string) string {
	return run(t, `{"conversation_id":"conv-1","name":"G","creator_id":"user-1",`+
		`"created_at":"`+createdAt+`",`+genesisFields(genesis)+`,`+
		`"is_public":1,"slug":"a-group","join_allowed_tiers":"`+joinTiers+`"}`,
		[]string{`{"rows":[]}`, `{"rows":[{"tier":"` + tier + `"}]}`}, oh.TxAuto)
}

func TestCreateGroup_aPremiumMemberCannotMakeItVIPOnly(t *testing.T) {
	ack := createAs(t, "PREMIUM", "VIP")
	// MUTATION: CanSetJoinAllowedTiers removed.
	if !strings.Contains(ack, `"TIER_GATE"`) || created(t) {
		t.Fatalf("VIP-only is a VIP's to set, and nothing is created; ack was %s", ack)
	}
}

func TestCreateGroup_aPremiumMemberMayOpenItToPremiumAndAbove(t *testing.T) {
	createAs(t, "PREMIUM", "PREMIUM,VIP")
	if !created(t) {
		t.Fatalf("Premium+ admits its Premium creator; transactions were %v", oh.Host.TxOps)
	}
}

func TestCreateGroup_aVIPMemberMayMakeItVIPOnly(t *testing.T) {
	createAs(t, "VIP", "VIP")
	if !created(t) {
		t.Fatalf("a VIP may make it VIP-only; transactions were %v", oh.Host.TxOps)
	}
}

func TestCreateGroup_everyOtherGateStillRefuses(t *testing.T) {
	for name, c := range map[string]struct {
		body, want string
		reads      []string
	}{
		"a FREE public group":          {createBody(1, "a-group"), "public groups require Premium or VIP", free},
		"a private group":              {createBody(0, ""), oh.PrivateGroupNotOnServer, nil},
		"an invalid slug":              {createBody(1, "A B"), "invalid slug", vip},
		"a name over its bound":        {strings.Replace(createBody(1, "a-group"), `"name":"G"`, `"name":"`+strings.Repeat("x", oh.GroupNameMaxRunes+1)+`"`, 1), oh.ReasonFieldTooLong, nil},
		"a description over its bound": {strings.Replace(createBody(1, "a-group"), `"name":"G"`, `"name":"G","description":"`+strings.Repeat("x", oh.GroupDescriptionMaxRunes+1)+`"`, 1), oh.ReasonFieldTooLong, nil},
		"is_public neither 0 nor 1":    {strings.Replace(createBody(1, "a-group"), `"is_public":1`, `"is_public":2`, 1), "is_public must be 0 or 1", nil},
		"max_participants past 1024":   {strings.Replace(createBody(1, "a-group"), `"name":"G"`, `"name":"G","max_participants":1025`, 1), "a public group holds up to 1024 members", nil},
		"max_participants below 1024":  {strings.Replace(createBody(1, "a-group"), `"name":"G"`, `"name":"G","max_participants":256`, 1), "max_participants is fixed", nil},
		"no genesis":                   {`{"conversation_id":"conv-1","name":"G","creator_id":"user-1","is_public":1,"created_at":"` + createdAt + `"}`, "genesis_link_blob", nil},
		"created for another":          {strings.Replace(createBody(1, "a-group"), `"creator_id":"user-1"`, `"creator_id":"user-2"`, 1), "creator_id must match caller", nil},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "user-1"
		oh.Host.QueryResults = append([]string{finished, oh.NoRecord}, withReservation(c.body, c.reads)...)
		oh.Host.BatchResults = guardReads()
		oh.Host.TxResults = []string{budget, oh.TxAuto}

		ack := oh.RunMain(t, main, c.body)

		// MUTATION: each gate removed in turn.
		if !strings.Contains(ack, c.want) || created(t) {
			t.Fatalf("%s: refused %q and nothing created; got %s", name, c.want, ack)
		}
	}
}

func indexOf(ops []oh.TxOp, fragment string) int {
	for i, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			return i
		}
	}
	return -1
}

// constraintAt is a commit the host rolled back at statement `i` on a
// constraint — a key another row holds.
func constraintAt(i int) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "UNIQUE constraint failed", "code": "CONSTRAINT_VIOLATION"}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}

// The group's avatar files are claimed in its creation's commit: unclaimed, another account could claim a file it saw through
// discovery, deny the group its own avatar and keep it pinned. One claim when
// both avatars are one file; a file another owner holds is refused by name.
func TestCreateGroup_claimsItsAvatarFilesAndRefusesAnotherOwners(t *testing.T) {
	const cid = "QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"
	const claim = "INSERT INTO avatar_files (cid, owner, size_bytes, charged_to) SELECT ?, ?, ?, ?"
	body := strings.Replace(createBody(1, "a-group"), `"is_public":1`,
		`"is_public":1,"avatar_url":"ipfs://`+cid+`","public_avatar_cid":"`+cid+`"`, 1)
	run(t, body, vip, oh.TxAuto)
	ops := oh.CommitWith(t, "INSERT INTO conversations", claim)
	claims := 0
	for _, op := range ops {
		if strings.Contains(op.SQL, claim) {
			claims++
			// Charged to the creator at the size measured.
			if !strings.Contains(fmt.Sprint(op.Args), fmt.Sprintf("%s conversation:conv-1 %d user-1", cid, avatarBytes)) {
				t.Fatalf("claimed for the group, charged to its creator; args %v", op.Args)
			}
		}
	}
	// MUTATION: no claim at creation — the group's avatar is anyone's to take.
	if claims != 1 {
		t.Fatalf("one claim for the one file; ops %v", ops)
	}
	if len(oh.StorageStatCalls) != 1 || oh.StorageStatCalls[0] != cid {
		t.Fatalf("the one file is measured once: %v", oh.StorageStatCalls)
	}

	// MUTATION: Taken answering the avatar's key as no constraint of its own —
	// the failure answered as a storage error, retried for ever.
	ack := run(t, body, vip, constraintAt(indexOf(ops, "AND owner != ?")))
	if !strings.Contains(ack, "avatar_not_owned") || !strings.Contains(ack, `"retryable":false`) {
		t.Fatalf("refused by name, for good; got %s", ack)
	}
	// Held to the group photos' own bound, not to the storage quota.
	// MUTATION: the bound read from the storage the card shows.
	bound := ops[indexOf(ops, "AND charged_to = ?")]
	if strings.Contains(bound.SQL, "message_attachments") || strings.Contains(bound.SQL, "file_claims") ||
		!strings.Contains(fmt.Sprint(bound.Args), fmt.Sprint(float64(oh.GroupAvatarBudgetBytes))) {
		t.Fatalf("the bound is the group photos' budget; %s %v", bound.SQL, bound.Args)
	}
	// MUTATION: the bound's statement answered as the file being another's,
	// or as a plan's limit.
	ack = run(t, body, vip, constraintAt(indexOf(ops, "AND charged_to = ?")))
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.ReasonGroupPhotoLimit) ||
		!strings.Contains(ack, oh.GroupPhotoLimitMessage) || !strings.Contains(ack, `"retryable":false`) {
		t.Fatalf("past the group photos' bound is refused by name, for good; got %s", ack)
	}
}

// The group's avatar is measured before its creation's commit: larger than an avatar at its cap, or never uploaded here, is
// refused for good; not visible yet, or a failed stat, is retried; nothing is
// committed in any of them.
func TestCreateGroup_sv1_itsAvatarIsMeasuredBeforeTheCommit(t *testing.T) {
	const cid = "QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"
	body := strings.Replace(createBody(1, "a-group"), `"is_public":1`,
		`"is_public":1,"public_avatar_cid":"`+cid+`"`, 1)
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
		ack := run(t, body, vip, oh.TxAuto)
		if !strings.Contains(ack, c.want) || !strings.Contains(ack, fmt.Sprintf(`"retryable":%v`, c.retryable)) {
			t.Fatalf("%s: answered %s (retryable %v); got %s", name, c.want, c.retryable, ack)
		}
		// MUTATION: the stat's answer ignored — the file claimed unmeasured.
		// MUTATION: the creation budget charged before the checks — a refusal costs a creation.
		if len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: nothing is committed, the budget's charge included", name)
		}
	}
}

// No wallet in the code. A held slug is refused like a word of the
// public list; a slug granted to the caller's wallet is created with its grant
// consumed in the creation's commit; a hold or a spent grant meeting the commit
// fails it at the claim, by name, and nothing is created.
func TestCreateGroup_aHeldSlugIsRefused_aGrantedOneCreatedAndItsGrantConsumed(t *testing.T) {
	body := createBody(1, "a-group")
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	oh.Host.QueryResults = append(append([]string{finished, oh.NoRecord}, withReservationAs(body, public(), oh.NameHeldRows)...), oh.NothingOwed)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	ack := oh.RunMain(t, main, body)
	// MUTATION: the hold ignored — a slug the operator holds is taken.
	if !strings.Contains(ack, "this slug is reserved") || created(t) {
		t.Fatalf("a held slug is refused and nothing created; got %s", ack)
	}

	body = createBody(1, "held-slug")
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	oh.Host.QueryResults = append(append([]string{finished, oh.NoRecord}, withReservationAs(body, public(), oh.NameGrantedRows)...), oh.NothingOwed)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	ack = oh.RunMain(t, main, body)
	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a granted reserved slug is created; got %s", ack)
	}
	ops := oh.CommitWith(t, "INSERT INTO conversations", "DELETE FROM reserved_name_grants", "INSERT INTO held_names")
	// The grant is the CREATING account's (the caller): a slug granted to an
	// account is taken by its new public group, not only set on an old one.
	// MUTATION: the grant not consumed — one grant makes two groups.
	if args := oh.ArgsOf(ops, "DELETE FROM reserved_name_grants"); !strings.Contains(args, "held-slug slug user-1") {
		t.Fatalf("the caller's slug grant is consumed in the commit; got %s", args)
	}
	at := indexOf(ops, "INSERT INTO held_names")
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO held_names"), "idempotency_log") {
		t.Fatalf("the claim is held to the write's record: %s", oh.SQLOf(ops, "INSERT INTO held_names"))
	}

	// The same commit failing at the claim: refused name_reserved, nothing written.
	results := make([]map[string]interface{}, len(ops))
	for i := range results {
		results[i] = map[string]interface{}{"kind": "exec"}
	}
	results[at] = map[string]interface{}{"kind": "exec", "error": "CHECK constraint failed", "code": "CONSTRAINT_VIOLATION"}
	failed, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": at, "results": results})
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	oh.Host.QueryResults = append(append([]string{finished, oh.NoRecord}, withReservationAs(body, public(), oh.NameGrantedRows)...), oh.NothingOwed)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, string(failed)}
	ack = oh.RunMain(t, main, body)
	if !strings.Contains(ack, `"name_reserved"`) || !strings.Contains(ack, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("a grant spent since the read fails the commit by name; got %s", ack)
	}
}

func TestCreateGroup_aFailedReservationReadIsRetryableAndCreatesNothing(t *testing.T) {
	body := createBody(1, "a-group")
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	oh.Host.QueryResults = append([]string{finished, oh.NoRecord}, withReservationAs(body, public(), ``)...)
	oh.Host.BatchResults = guardReads()
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	ack := oh.RunMain(t, main, body)
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || created(t) {
		t.Fatalf("could not read is retryable, never free; got %s", ack)
	}
}

// The account the operator granted
// a held slug CREATES its public group with it (CreateGroupModal →
// conversation-create-group). Another account is refused; a second creation
// with the same slug meets the slug's unique index.
func TestCreateGroup_aGrantedAccountCreatesItsGroup_anotherIsRefused_aSecondCreateIsTaken(t *testing.T) {
	body := createBody(1, "held-slug")
	script := func(jwt, reservation string, tx string) string {
		oh.ResetHost()
		oh.Host.CallerJWT = jwt
		oh.Host.QueryResults = append(append([]string{finished, oh.NoRecord}, withReservationAs(body, public(), reservation)...), oh.NothingOwed)
		oh.Host.BatchResults = guardReads()
		oh.Host.TxResults = []string{budget, tx}
		return oh.RunMain(t, main, body)
	}
	// The grantee creates: done, its grant consumed in the creation's commit.
	if ack := script("user-1", oh.NameGrantedRows, oh.TxAuto); !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("the grantee creates its group with the held slug; got %s", ack)
	}
	ops := oh.CommitWith(t, "INSERT INTO conversations", "DELETE FROM reserved_name_grants")
	if q := oh.Host.Queries[len(oh.Host.Queries)-2]; !strings.Contains(q.Query, "FROM reserved_name_grants") || !strings.Contains(q.Args, `"held-slug","slug","user-1","user-1"]`) {
		t.Fatalf("the grant is read for the creating account; got %+v", q)
	}
	slugAt := indexOf(ops, "UPDATE conversations SET slug")

	// Another account: the slug is held and not its own grant — refused.
	if ack := script("user-1", oh.NameHeldRows, oh.TxAuto); !strings.Contains(ack, "this slug is reserved") || created(t) {
		t.Fatalf("an account without the grant is refused; got %s", ack)
	}
	// ... and one whose grant was spent between its read and its commit is
	// refused by the commit, name_reserved.
	results := make([]map[string]interface{}, len(ops))
	for i := range results {
		results[i] = map[string]interface{}{"kind": "exec"}
	}
	claimAt := indexOf(ops, "INSERT INTO held_names")
	results[claimAt] = map[string]interface{}{"kind": "exec", "error": "CHECK constraint failed", "code": "CONSTRAINT_VIOLATION"}
	failed, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": claimAt, "results": results})
	if ack := script("user-1", oh.NameGrantedRows, string(failed)); !strings.Contains(ack, `"name_reserved"`) {
		t.Fatalf("a grant spent since the read: name_reserved; got %s", ack)
	}
	// A second creation with the same slug: the first group holds it.
	results[claimAt] = map[string]interface{}{"kind": "exec"}
	results[slugAt] = map[string]interface{}{"kind": "exec", "error": "UNIQUE constraint failed: conversations.slug", "code": "CONSTRAINT_VIOLATION"}
	failed, _ = json.Marshal(map[string]interface{}{"committed": false, "failed_index": slugAt, "results": results[:slugAt+1]})
	if ack := script("user-1", oh.NameFreeRows, string(failed)); !strings.Contains(ack, "slug already taken") {
		t.Fatalf("a second creation with the slug is taken; got %s", ack)
	}
}

// HOW MANY PUBLIC GROUPS ONE ACCOUNT OWNS is held in the creation's own commit: a
// statement after the row's insert counts the creator's live public groups against
// its plan's limit and fails on the row's key past it, answered CONFLICT
// group_limit, for good, with a sentence a build before this one prints as it is.
func TestCreateGroup_theCreatorsPublicGroupsAreHeldToItsPlanInTheCommit(t *testing.T) {
	body := createBody(1, "a-group")
	run(t, body, vip, oh.TxAuto)
	ops := oh.CommitWith(t, "INSERT INTO conversations")
	at := indexOf(ops, oh.LivePublicGroupsOwnedSQL)
	// MUTATION: the statement dropped — a paid account creates without end.
	if at < 0 {
		t.Fatalf("the owned-groups limit is a statement of the commit; ops %v", ops)
	}
	// The creator, and its plan's limit (VIP 50).
	if args := fmt.Sprint(ops[at].Args); !strings.Contains(args, "user-1") || !strings.Contains(args, "50") {
		t.Fatalf("held to the creator's own plan; args %s", args)
	}
	if oh.PublicGroupsOwnedLimit("PREMIUM") != 10 || oh.PublicGroupsOwnedLimit("VIP") != 50 ||
		oh.PublicGroupsOwnedLimit("FREE") != 0 {
		t.Fatalf("Premium 10, VIP 50, Free none")
	}
	// MUTATION: answered as the slug taken, or as a plan to upgrade to (TIER_GATE).
	ack := run(t, body, vip, constraintAt(at))
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.ReasonGroupLimit) ||
		!strings.Contains(ack, oh.GroupLimitMessage) || !strings.Contains(ack, `"retryable":false`) {
		t.Fatalf("past the limit is refused by name, for good; got %s", ack)
	}
}

// A creation over the hour's or the day's budget is refused RATE_LIMITED by name,
// retryable, and nothing of the group is written. The budget is charged last, so a
// creation refused by an earlier check costs nothing.
func TestCreateGroup_aCreationOverTheBudgetIsRefusedForGoodAndWritesNoGroup(t *testing.T) {
	const overBudget = `{"committed":true,"results":[{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":0}]}`
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	body := createBody(1, "a-group")
	// Every check of the creation passes; the budget, charged last, is spent.
	oh.Host.QueryResults = append(append([]string{finished, oh.NoRecord}, withReservation(body, vip)...), oh.NothingOwed)
	oh.Host.BatchResults = append(guardReads(), `{"results":[{"rows":[]},{"rows":[{"hour_limit":10}]}]}`)
	oh.Host.TxResults = []string{overBudget, `{"rows":[]}`, `{"rows":[{"hour_limit":10}]}`}
	storedAvatars(body)
	ack := oh.RunMain(t, main, body)
	// MUTATION: no budget — a create-and-delete loop without end.
	// MUTATION: RATE_LIMITED — the app holds the group back for an hour, a group in the
	// creator's list that nobody else can see.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.ReasonGroupCreateBudget) ||
		!strings.Contains(ack, `"retryable":false`) || !strings.Contains(ack, `"retry_after"`) {
		t.Fatalf("over budget is a final CONFLICT by name, with retry_after; got %s", ack)
	}
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "INSERT INTO conversations") {
			t.Fatalf("no group is written over budget")
		}
	}
}
