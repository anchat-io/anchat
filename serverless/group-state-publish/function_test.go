//go:build !wasip1

// group-state.publish claims a position on a group's chain once, and refuses a
// link no member would accept before it claims one.
//
// RULE FOR THIS FILE: every assertion traces to that contract
// (oramahost/groupstateguard.go).
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	alice = oh.NewTestGroupAccount("alice", 1)
	bob   = oh.NewTestGroupAccount("bob", 2)

	genesis = oh.SignTestGroupLink("g1", nil, alice, "2026-10-04T09:00:00.000Z", alice)
	addBob  = oh.SignTestGroupLink("g1", &genesis, alice, "2026-10-04T10:00:00.000Z", alice, bob)
)

func publishBody(l oh.TestGroupLink) string {
	b, err := json.Marshal(map[string]interface{}{
		"conversation_id": "g1", "seq": l.Link.Seq, "link_blob": l.Link.LinkBlob,
		"author_sig": l.Link.AuthorSig, "created_at": l.Link.CreatedAt,
	})
	if err != nil {
		panic(err)
	}
	return string(b)
}

// The reads before the commit: the caller, the link at the position (none —
// the replay check), the write's record (none), their membership.
func publishReads() []string {
	return []string{`[{"user_id":"alice","is_active":1}]`, `[]`, oh.NoRecord, `[{"c":1}]`}
}

// lostAt is a commit the host rolled back at statement i on a constraint: the
// link's position, taken since the guard's read.
func lostAt(i int) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "UNIQUE constraint failed", "code": "CONSTRAINT_VIOLATION"}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}

// claimAt: the link's claim in the commit — after the record, the first change.
const claimAt = 1

// storedLink is the row the replay check reads at the position.
func storedLink(l oh.TestGroupLink, author string) string {
	b, err := json.Marshal([]map[string]string{{
		"link_blob": l.Link.LinkBlob, "author_sig": l.Link.AuthorSig, "author_user_id": author,
	}})
	if err != nil {
		panic(err)
	}
	return string(b)
}

func inserted() bool {
	return strings.Contains(strings.Join(oh.Host.TxOps, ""), "INSERT INTO group_state_links")
}

func TestPublish_anHonestLinkIsWritten(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	oh.Host.QueryResults = publishReads()
	oh.Host.BatchResults = []string{oh.GuardReads(&genesis, alice, bob)}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, publishBody(addBob))

	if !inserted() || !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("an honest link is written; ack %s", ack)
	}
}

func TestPublish_aLinkNoMemberAcceptsIsNeverWritten(t *testing.T) {
	// Written, it would hold position 1 for good, and nobody could sign past it.
	for name, c := range map[string]struct {
		link   oh.TestGroupLink
		reads  string
		reason string
	}{
		"signed by an outsider": {
			oh.SignTestGroupLink("g1", &genesis, bob, "2026-10-04T10:00:00.000Z", alice, bob),
			oh.GuardReads(&genesis, alice, bob), oh.LinkRefusedAuthorNotMember,
		},
		"a member without a published key": {
			addBob, oh.GuardReads(&genesis, alice), oh.LinkRefusedUnknownMember,
		},
		"skips a position": {
			addBob, oh.GuardReads(nil, alice, bob), oh.LinkRefusedNotNext,
		},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-alice"
		oh.Host.QueryResults = publishReads()
		if c.link.Fields.AuthorUserID == "bob" {
			oh.Host.QueryResults[0] = `[{"user_id":"bob","is_active":1}]`
		}
		oh.Host.BatchResults = []string{c.reads}

		ack := oh.RunMain(t, main, publishBody(c.link))

		if !strings.Contains(ack, `"`+oh.ChainLinkRefused+`"`) || !strings.Contains(ack, c.reason) {
			t.Fatalf("%s: refused with its reason; got %s", name, ack)
		}
		if inserted() {
			t.Fatalf("%s: nothing may be written", name)
		}
	}
}

func TestPublish_aLostRaceIsStillAConflict(t *testing.T) {
	// Another member's link took position 1 meanwhile: the link before is the
	// same, so this one passes the guard and meets the position — the CONFLICT
	// the client signs again on, never a refusal it would give up on.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	oh.Host.QueryResults = publishReads()
	// What holds the position after the insert lost: another member's link.
	other := oh.SignTestGroupLink("g1", &genesis, alice, "2026-10-04T10:30:00.000Z", alice)
	oh.Host.QueryResults = append(oh.Host.QueryResults, storedLink(other, "alice"))
	oh.Host.BatchResults = []string{oh.GuardReads(&genesis, alice, bob)}
	oh.Host.TxResults = []string{lostAt(claimAt)}

	ack := oh.RunMain(t, main, publishBody(addBob))

	if !strings.Contains(ack, `"CONFLICT"`) || strings.Contains(ack, oh.ChainLinkRefused) {
		t.Fatalf("a lost race is a conflict; got %s", ack)
	}
}

func TestPublish_aNonParticipantIsRefusedBeforeAnyRead(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	// The caller, no link of theirs at the position, no record, not a participant.
	oh.Host.QueryResults = []string{`[{"user_id":"alice","is_active":1}]`, `[]`, oh.NoRecord, `[]`}

	ack := oh.RunMain(t, main, publishBody(addBob))

	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a stranger gets no read of the chain; ack %s reads %v", ack, oh.Host.TxOps)
	}
}

// group-state.publish runs once, however often the outbox sends it:
// the position itself is the record, and a link this caller already landed
// there is answered as done — found right after auth, before the gates.

func TestPublish_aReplayIsAnsweredAsDoneEvenAfterTheCallerLeft(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	// The link landed; alice has left the group since. No membership read is
	// scripted: one would find nothing and answer AUTH_FORBIDDEN.
	oh.Host.QueryResults = []string{`[{"user_id":"alice","is_active":1}]`, storedLink(addBob, "alice")}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, publishBody(addBob))

	// MUTATION: the replay check removed, or moved below the membership check.
	if inserted() || len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes, reads the chain for the guard and announces nothing; tx %v", oh.Host.TxOps)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"deduped":true`) {
		t.Fatalf("a replay is answered as done, got %s", ack)
	}
}

func TestPublish_aRunThatRacedItsOwnReplayIsDoneNotAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	// Both runs passed the replay check; the other one inserted first.
	oh.Host.QueryResults = append(publishReads(), storedLink(addBob, "alice"))
	oh.Host.BatchResults = []string{oh.GuardReads(&genesis, alice, bob)}
	oh.Host.TxResults = []string{lostAt(claimAt)}

	ack := oh.RunMain(t, main, publishBody(addBob))

	// MUTATION: the read after a lost insert removed — the outbox row goes
	// FAILED on a link that landed, and every change queued behind it with it.
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"deduped":true`) {
		t.Fatalf("its own link at the position is done, got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("the run that wrote it announced it; this one announces nothing: %v", oh.Host.Publishes)
	}
}

func TestPublish_anotherCallersCopyOfTheLinkIsNotTheirs(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	// The same blob and signature at the position, written by bob: not a
	// replay of alice's request, so it goes on to the gates.
	oh.Host.QueryResults = []string{`[{"user_id":"alice","is_active":1}]`, storedLink(addBob, "bob"), oh.NoRecord, `[]`}

	ack := oh.RunMain(t, main, publishBody(addBob))

	// MUTATION: the author left out of the comparison.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("someone else's row answers nothing for this caller, got %s", ack)
	}
}

func TestPublish_aReplayCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	for name, reads := range map[string][]string{
		"before the gates":    {`[{"user_id":"alice","is_active":1}]`}, // the first read fails
		"after a lost insert": append(publishReads(), ""),              // the second one does
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-alice"
		oh.Host.QueryResults = reads
		oh.Host.BatchResults = []string{oh.GuardReads(&genesis, alice, bob)}
		oh.Host.TxResults = []string{lostAt(claimAt)}

		ack := oh.RunMain(t, main, publishBody(addBob))

		// MUTATION: a failed read taken for "not this link" — a CONFLICT the
		// outbox gives up on, or a link written past a check never made.
		if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
			t.Fatalf("%s: refused retryably, got %s", name, ack)
		}
		if name == "before the gates" && inserted() {
			t.Fatalf("%s: nothing is written", name)
		}
	}
}

// The announcement goes to the group's own accepted members,
// owed in the commit that writes the link — never to the publisher's contacts.
func TestPublish_theAnnouncementIsOwedToTheGroupsMembersInTheLinksCommit(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	oh.Host.QueryResults = publishReads()
	oh.Host.BatchResults = []string{oh.GuardReads(&genesis, alice, bob)}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, publishBody(addBob))

	if !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("an honest link is written; ack %s", ack)
	}
	// MUTATION (the old code): the announcement after the commit, to every
	// contact of the publisher — a DM peer learns the private group and that
	// the publisher is in it.
	ops := oh.CommitWith(t, "INSERT INTO group_state_links", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	owed := oh.SQLOf(ops, "INSERT INTO fanout_owed")
	if !strings.Contains(owed, "FROM conversation_participants") ||
		!strings.Contains(owed, "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") ||
		!strings.Contains(oh.ArgsOf(ops, "INSERT INTO fanout_owed"), "group-state.changed") {
		t.Fatalf("the change is owed to the group's accepted members, selected in the commit: %s", owed)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "user_blocks") {
			t.Fatalf("no contact of the publisher is read: %s", q.Query)
		}
	}
	if len(oh.WriteTxs(t)) != 1 {
		t.Fatalf("one commit: the link and its announcement; got %v", oh.WriteTxs(t))
	}
}

// A member removed between the read and the commit claims no
// position — the membership is the commit's guard.
func TestPublish_aMemberRemovedBeforeTheCommitIsRefusedInIt(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	oh.Host.QueryResults = publishReads()
	oh.Host.BatchResults = []string{oh.GuardReads(&genesis, alice, bob)}
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	ack := oh.RunMain(t, main, publishBody(addBob))

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	if guard := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(guard, "left_at IS NULL") ||
		!strings.Contains(guard, "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") {
		t.Fatalf("the guard is the accepted membership: %s", guard)
	}
	// The refusal is read in the commit (oh.MemberWriteRefusal): not a
	// participant when the membership is gone, the link's change otherwise.
	if rec := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(rec, oh.ReasonNotAParticipant) {
		t.Fatalf("refused by name; got %s", rec)
	}
	if !strings.Contains(ack, `"`+oh.ChainLinkRefused+`"`) && !strings.Contains(ack, oh.ReasonNotAParticipant) {
		t.Fatalf("refused; got %s", ack)
	}
}

// A link's membership change is held in the commit. Adding is an
// owner's or admin's, of someone present; dropping is of someone gone.
func TestPublish_m11_theLinksChangeIsHeldInTheCommit(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	oh.Host.QueryResults = publishReads()
	oh.Host.BatchResults = []string{oh.GuardReads(&genesis, alice, bob)}
	oh.Host.TxResults = []string{oh.TxAutoRefused}

	ack := oh.RunMain(t, main, publishBody(addBob))

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	guard := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the commit's guard back to oh.MemberStands alone — any member's
	// link changing the membership is stored.
	want := oh.MembershipChangeStands("g1", "alice", oh.GroupStateChange{Added: []string{"bob"}})
	if !strings.Contains(guard, want.SQL) || !strings.Contains(oh.ArgsOf(ops, "INSERT INTO idempotency_log"), `["bob"]`) {
		t.Fatalf("the add is held to an admin's authority and bob's presence: %s", guard)
	}
	if !strings.Contains(ack, oh.LinkRefusedChangeNotAgreed) || !strings.Contains(ack, oh.ChainLinkRefused) {
		t.Fatalf("a change the group does not support is refused by name; got %s", ack)
	}
	if inserted() && !strings.Contains(oh.SQLOf(ops, "INSERT INTO group_state_links"), "applied = 1") {
		t.Fatal("the link is written only where the guard held")
	}
}

func opsJSON(ops []oh.TxOp) string {
	b, _ := json.Marshal(ops)
	return string(b)
}

// A refused link holds no claim on the position. The
// record is keyed on the link too, so another link the caller signs for the
// same position is its own request, never `request_key_reused`.
func TestPublish_r11_theRecordIsKeyedOnTheLink(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"
	oh.Host.QueryResults = publishReads()
	oh.Host.BatchResults = []string{oh.GuardReads(&genesis, alice, bob)}
	oh.Host.TxResults = []string{oh.TxAuto}

	oh.RunMain(t, main, publishBody(addBob))

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	// MUTATION: req.AuthorSig left out of the request key.
	key := oh.RecordKey("group-state.publish", "alice", oh.RequestKey("g1", "1", addBob.Link.AuthorSig))
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO idempotency_log"), key) {
		t.Fatalf("the record names the position and the link; got %s", oh.ArgsOf(ops, "INSERT INTO idempotency_log"))
	}
}

func TestPublish_aGenesisIsNeverPublished(t *testing.T) {
	// MUTATION: seq 0 accepted — a member of a group with an empty chain writes a
	// genesis naming itself the owner.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-alice"

	ack := oh.RunMain(t, main, publishBody(genesis))

	if !strings.Contains(ack, `"VALIDATION_FAILED"`) || inserted() || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a genesis rides only in the creation; got %s", ack)
	}
}

// The roles decide who may close a departure: the owner or an admin, never a
// plain member, whatever the server says about who is gone.
func TestPublish_aClosingLinkNeedsAManager(t *testing.T) {
	carol := oh.NewTestGroupAccount("carol", 3)
	head := oh.SignTestGroupLink("g1", &genesis, alice, "2026-10-04T10:00:00.000Z", alice, bob, carol)
	at := "2026-10-04T11:00:00.000Z"
	for name, c := range map[string]struct {
		by     oh.TestGroupAccount
		stored bool
	}{
		"a plain member closes carol's departure": {bob, false},
		"the owner closes it":                     {alice, true},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-" + c.by.UserID
		oh.Host.QueryResults = publishReads()
		oh.Host.QueryResults[0] = `[{"user_id":"` + c.by.UserID + `","is_active":1}]`
		oh.Host.BatchResults = []string{oh.GuardReads(&head, alice, bob, carol)}
		oh.Host.TxResults = []string{oh.TxAuto}
		closing := oh.SignTestGroupLink("g1", &head, c.by, at, alice, bob)

		ack := oh.RunMain(t, main, publishBody(closing))

		// MUTATION: the Removal class open to any member — a plain member with a
		// hostile server signs anyone out.
		if c.stored != inserted() {
			t.Fatalf("%s: stored=%v; ack %s", name, inserted(), ack)
		}
		if !c.stored && (!strings.Contains(ack, oh.ChainLinkRefused) || !strings.Contains(ack, oh.LinkRefusedChangeNotAllowed)) {
			t.Fatalf("%s: refused by name; got %s", name, ack)
		}
	}
}

// The successor the vanish named publishes its succession: stored on the
// server's own record of the vanish, refused on anything else.
func TestPublish_aSuccessionIsHeldToTheVanishOnRecord(t *testing.T) {
	head := oh.SignTestGroupLink("g1", &genesis, alice, "2026-10-04T10:00:00.000Z", alice, bob.As(oh.RoleAdmin))
	proof, record := oh.TestVanishRecord("alice")
	otherProof, otherRecord := oh.TestVanishRecord("mallory")
	at := "2026-10-04T11:00:00.000Z"
	for name, c := range map[string]struct {
		proof  []byte
		record string
		stored bool
	}{
		"alice's vanish on record":           {proof, record, true},
		"another account's vanish":           {otherProof, record, false},
		"a vanish the server holds for none": {proof, otherRecord, false},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-bob"
		oh.Host.QueryResults = publishReads()
		oh.Host.QueryResults[0] = `[{"user_id":"bob","is_active":1}]`
		oh.Host.BatchResults = []string{oh.GuardReads(&head, bob), c.record}
		oh.Host.TxResults = []string{oh.TxAuto}
		link := oh.SignTestGroupLinkWithProof("g1", &head, bob, at, c.proof, bob.As(oh.RoleOwner))

		ack := oh.RunMain(t, main, publishBody(link))

		// MUTATION: VanishRecord.Holds returning true — an admin with a hostile
		// server takes a group whose owner is alive.
		if c.stored != inserted() {
			t.Fatalf("%s: stored=%v; ack %s", name, inserted(), ack)
		}
		if !c.stored && !strings.Contains(ack, oh.LinkRefusedChangeNotAllowed) {
			t.Fatalf("%s: refused by name; got %s", name, ack)
		}
	}
}
