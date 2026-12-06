//go:build !wasip1

// A vanishing owner's groups go to their longest-standing paid admin, or are
// deleted for everyone when there is none — never left ownerless, and never deleted on a guess.
//
// RULE FOR THIS FILE: every case traces to that decision, or to the rule that a
// database hiccup must not decide a deletion.
package oramahost

import (
	"fmt"
	"strings"
	"testing"
)

// The strict tier read of one user: their row, then their subscription.
func tierReads(tier string) []string {
	subs := `{"rows":[]}`
	if tier != "" {
		subs = `{"rows":[{"tier":"` + tier + `"}]}`
	}
	return []string{`{"rows":[{"username":"u","display_name":"","preferences":""}]}`, subs}
}

// audienceReads is a group's audience read in full — its participants — then,
// after its commit, the read of what it owes, delivered.
func audienceReads(members ...string) []string {
	rows := make([]string, 0, len(members))
	for _, m := range members {
		rows = append(rows, `{"user_id":"`+m+`"}`)
	}
	return []string{`[` + strings.Join(rows, ",") + `]`, NothingOwed}
}

// nothingOwed: no copy an earlier run of this vanish still owes.
const nothingOwed = NothingOwed

func reads(parts ...[]string) []string {
	var out []string
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

func committed(t *testing.T, fragment string) bool {
	t.Helper()
	for _, raw := range WriteTxs(t) {
		if strings.Contains(raw, fragment) {
			return true
		}
	}
	return false
}

func TestResolveOwnedGroups_aGroupGoesToItsLongestStandingPaidAdmin(t *testing.T) {
	ResetHost()
	// a-1 joined first but holds no paid tier; a-2 is next and does.
	Host.QueryResults = reads(
		[]string{nothingOwed},
		[]string{`[{"conversation_id":"g1"}]`, `[{"user_id":"a-1"},{"user_id":"a-2"}]`},
		tierReads(""), tierReads("VIP"),
		audienceReads("a-1", "a-2"),
	)
	Host.TxResults = []string{TxAuto, TxAuto}

	handed, deleted, err := ResolveOwnedGroups("owner", "2026-10-05T12:00:00.000Z", "vanish-key")

	if err != nil || handed != 1 || deleted != 0 {
		t.Fatalf("one group handed over; got handed=%d deleted=%d err=%v", handed, deleted, err)
	}
	if !committed(t, `"conversation.owner-changed"`) {
		t.Fatalf("every member is told of the new owner; transactions %v", Host.TxOps)
	}
	// Every copy carries the conversation topic's seq, as a manual transfer's
	// does: the old owner's membership closes on the conversation axis.
	if !committed(t, "json_set(?, '$.server_seq'") {
		t.Fatal("the hand-over's copies must carry the conversation's seq")
	}
	ops := CommitWith(t, "SET created_by = ?")
	if got := ArgsOf(ops, "SET created_by = ?"); !strings.Contains(got, "a-2") || !strings.Contains(got, "owner") {
		t.Fatalf("the successor is the paid admin, guarded on the old owner; got %s", got)
	}
	if committed(t, "SET status = 'DELETED'") {
		t.Fatal("a group with an admin to take it is not deleted")
	}
	// The conversation's wake, owed in the commit with its event.
	if !committed(t, `"#home"`) {
		t.Fatal("the members are told")
	}
}

func TestResolveOwnedGroups_aGroupWithNoAdminIsDeletedWithItsRooms(t *testing.T) {
	ResetHost()
	Host.QueryResults = reads(
		[]string{nothingOwed},
		[]string{
			`[{"conversation_id":"g1"}]`,
			`[]`, // no admin
		},
		audienceReads("m-1"),
	)
	Host.TxResults = []string{TxAuto, TxAuto}

	handed, deleted, err := ResolveOwnedGroups("owner", "2026-10-05T12:00:00.000Z", "vanish-key")

	if err != nil || handed != 0 || deleted != 1 {
		t.Fatalf("one group deleted; got handed=%d deleted=%d err=%v", handed, deleted, err)
	}
	if !committed(t, `"conversation.deleted"`) {
		t.Fatalf("every member is told the group ended; transactions %v", Host.TxOps)
	}
	// The group and its rooms both end, the rooms by statements over the
	// group's rooms as the commit finds them — a fixed number, however many.
	ops := CommitWith(t, "SET status = 'DELETED'", "DELETE FROM group_rooms WHERE parent_group_id = ?")
	rooms := 0
	for _, op := range ops {
		if strings.Contains(op.SQL, "IN (SELECT conversation_id FROM group_rooms WHERE parent_group_id = ?)") {
			rooms++
		}
	}
	if rooms != 4 {
		t.Fatalf("the rooms end with the group, in four statements; got %d", rooms)
	}
}

func TestResolveOwnedGroups_onlyAPaidAdminCountsAsOne(t *testing.T) {
	// An admin whose tier lapsed cannot be made owner (transfer-owner's own
	// gate), so a group whose only admin is FREE has nobody to take it.
	ResetHost()
	Host.QueryResults = reads(
		[]string{nothingOwed},
		[]string{`[{"conversation_id":"g1"}]`, `[{"user_id":"a-1"}]`},
		tierReads(""),
		audienceReads("a-1"),
	)
	Host.TxResults = []string{TxAuto, TxAuto}

	_, deleted, err := ResolveOwnedGroups("owner", "t", "vanish-key")

	if err != nil || deleted != 1 || committed(t, "SET created_by = ?") {
		t.Fatalf("no paid admin, no hand-over; deleted=%d err=%v", deleted, err)
	}
}

func TestResolveOwnedGroups_aTierItCouldNotReadDecidesNothing(t *testing.T) {
	// The lenient read says FREE on a failure, and FREE for every admin means
	// deleting the group. A hiccup must refuse, never delete.
	ResetHost()
	Host.QueryResults = []string{nothingOwed, `[{"conversation_id":"g1"}]`, `[{"user_id":"a-1"}]`, ``}

	_, _, err := ResolveOwnedGroups("owner", "t", "vanish-key")

	if err == nil || len(WriteTxs(t)) != 0 {
		t.Fatalf("could-not-read is an error and writes nothing; err=%v tx=%v", err, Host.TxOps)
	}
}

func TestResolveOwnedGroups_whatCouldNotBeReadIsAnError(t *testing.T) {
	for name, q := range map[string][]string{
		"owed copies":  {``},
		"owned groups": {nothingOwed, ``},
		"admins":       {nothingOwed, `[{"conversation_id":"g1"}]`, ``},
		"rooms":        {nothingOwed, `[{"conversation_id":"g1"}]`, `[]`, ``},
	} {
		ResetHost()
		Host.QueryResults = q

		_, _, err := ResolveOwnedGroups("owner", "t", "vanish-key")

		if err == nil || len(WriteTxs(t)) != 0 {
			t.Fatalf("%s: could-not-read is an error and writes nothing; err=%v", name, err)
		}
	}
}

func TestResolveOwnedGroups_anAccountThatOwnsNothingWritesNothing(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{nothingOwed, `[]`}

	handed, deleted, err := ResolveOwnedGroups("owner", "t", "vanish-key")

	if err != nil || handed+deleted != 0 || len(Host.TxOps) != 0 {
		t.Fatalf("nothing owned, nothing done; got %d %d %v", handed, deleted, err)
	}
}

func TestResolveOwnedGroups_readsOnlyLiveGroupsTheAccountOwns(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{nothingOwed, `[]`}

	_, _, _ = ResolveOwnedGroups("owner", "t", "vanish-key")

	q := Host.Queries[1].Query
	for _, want := range []string{"created_by = ?", "conversation_type = 'GROUP'", "deleted_at IS NULL",
		"status != 'DELETED'"} {
		if !strings.Contains(q, want) {
			t.Fatalf("the owned-groups read must hold %q: %s", want, q)
		}
	}
}

func TestGroupSuccessor_isTheActiveAcceptedAdminInTheGroupLongest(t *testing.T) {
	// Longest by join_seq, which only the server writes — never joined_at,
	// which the client sends and could backdate to jump the line.
	// Every run picks the same one: earliest join_seq, then user id.
	ResetHost()
	Host.QueryResults = []string{`[]`}

	_, _ = GroupSuccessor("g1", "owner")

	q := Host.Queries[0].Query
	for _, want := range []string{"role = 'ADMIN'", "left_at IS NULL", "acceptance_status = 'ACCEPTED'",
		"user_id != ?", "ORDER BY join_seq ASC, user_id ASC"} {
		if !strings.Contains(q, want) {
			t.Fatalf("the successor read must hold %q: %s", want, q)
		}
	}
}

func TestGroupSuccessor_neverRanksOnATimeTheClientSent(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[]`}

	_, _ = GroupSuccessor("g1", "owner")

	if strings.Contains(Host.Queries[0].Query, "joined_at") {
		t.Fatalf("joined_at is the client's word and must not rank anyone: %s", Host.Queries[0].Query)
	}
}

func TestResolveOwnedGroups_handsOverEveryGroupBeforeDeletingAny(t *testing.T) {
	// g1 has no admin, g2 has one: g2 is handed over first, g1 deleted last —
	// a vanish refused after this keeps what it can.
	ResetHost()
	Host.QueryResults = reads(
		[]string{nothingOwed},
		[]string{`[{"conversation_id":"g1"},{"conversation_id":"g2"}]`, `[]`, `[{"user_id":"a-1"}]`},
		tierReads("VIP"),
		audienceReads("a-1"), // g2's
		audienceReads(),      // g1's
	)
	Host.TxResults = []string{TxAuto, TxAuto, TxAuto, TxAuto}

	handed, deleted, err := ResolveOwnedGroups("owner", "t", "vanish-key")

	if err != nil || handed != 1 || deleted != 1 {
		t.Fatalf("one of each; got %d %d %v", handed, deleted, err)
	}
	handoverAt, deleteAt := -1, -1
	for i, w := range WriteTxs(t) {
		if strings.Contains(w, "SET created_by = ?") {
			handoverAt = i
		}
		if strings.Contains(w, "SET status = 'DELETED'") {
			deleteAt = i
		}
	}
	if handoverAt < 0 || deleteAt < 0 || handoverAt > deleteAt {
		t.Fatalf("the hand-over commits before the delete; tx %v", WriteTxs(t))
	}
}

func TestResolveOwnedGroups_membersItCouldNotReadSettleNothing(t *testing.T) {
	// Settled on an audience it could not read, the group's members would
	// never be told — and a vanish runs this once.
	ResetHost()
	Host.QueryResults = []string{nothingOwed, `[{"conversation_id":"g1"}]`, `[]`, ``}

	_, _, err := ResolveOwnedGroups("owner", "t", "vanish-key")

	if err == nil || len(WriteTxs(t)) != 0 {
		t.Fatalf("could-not-read members is an error and writes nothing; err=%v", err)
	}
}

func TestGroupChange_theCommitDoesNotGrowWithTheGroup(t *testing.T) {
	// One statement set per member made a big group's commit too large to
	// complete — which would hold a vanish forever. The
	// change commits in a fixed size; the feeds follow in chunks.
	ResetHost()
	members := make([]string, 0, 50)
	feeds := make([]string, 0, 50)
	for i := 0; i < 50; i++ {
		m := "m-" + string(rune('a'+i%26)) + string(rune('a'+i/26))
		members = append(members, m)
		feeds = append(feeds, "user/"+m+"/feed")
	}
	change := GroupChange{
		ChangeKey: "vanish-key",
		Audience:  GroupAudience{ConversationID: "g1", ConvTopic: "conversation/g1", FeedTopics: feeds},
		EventType: "conversation.owner-changed",
		Data:      map[string]interface{}{"conversation_id": "g1"},
		IDs:       map[string]string{"conversation_id": "g1"},
		Canonical: true,
		State:     OwnerHandoverOps("g1", "owner", "m-aa", "t", Always()),
	}
	Host.TxResults = []string{TxAuto}

	seq, _, err := change.Commit()
	if err != nil || seq == 0 {
		t.Fatalf("the change commits; seq=%d err=%v", seq, err)
	}
	// MUTATION: a statement set per member — a big group's commit too large
	// to complete.
	if n := strings.Count(Host.TxOps[0], `"kind":`); n > 20 {
		t.Fatalf("the change's commit holds %d statements for 50 members", n)
	}
	// A feed copy carries the conversation's seq, set in the commit: never a
	// reference read after it, which a later event could already have moved.
	if !strings.Contains(SQLOf(CommitWith(t, "SELECT DISTINCT ?, ?, t.topic"), "SELECT DISTINCT ?, ?, t.topic"), "json_set(?, '$.server_seq'") {
		t.Fatal("a canonical copy carries the conversation's seq")
	}
}

func TestOwnerHandoverOps_theRolesMoveOnlyIfTheHandOverTook(t *testing.T) {
	// A concurrent hand-over that moved created_by first must leave this one a
	// no-op, never a second OWNER role beside the real owner.
	for _, op := range OwnerHandoverOps("g1", "owner", "succ", "t", Always())[1:3] {
		if !strings.Contains(op.SQL, "EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND created_by = ?)") {
			t.Fatalf("a role write must be guarded on the hand-over having taken: %s", op.SQL)
		}
		if n := len(op.Args); op.Args[n-1] != "succ" || op.Args[n-2] != "g1" {
			t.Fatalf("guarded on the new owner of this group; args %v", op.Args)
		}
	}
}

func TestGroupAudienceFor_eachReadItCouldNotMakeIsSaid(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{``}
	if _, ok := GroupAudienceFor("g1", "owner"); ok {
		t.Fatal("an audience it could not read in full is not an audience")
	}
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"m-1"}]`}
	a, ok := GroupAudienceFor("g1", "owner")
	if !ok || len(a.FeedTopics) != 2 {
		t.Fatalf("read in full, every member is in it; got %+v ok=%v", a, ok)
	}
}

// A change owes every member's feed a copy, and the copies it could not land
// are delivered by its retry — never lost (for the members a delete removes,
// the feed copy is the only one they can read).

func fiftyMemberChange() GroupChange {
	feeds := make([]string, 0, 50)
	for i := 0; i < 50; i++ {
		feeds = append(feeds, "user/m-"+string(rune('a'+i%26))+string(rune('a'+i/26))+"/feed")
	}
	return GroupChange{
		ChangeKey: "vanish-key",
		Audience: GroupAudience{
			ConversationID: "g1", Actor: "owner", ConvTopic: "conversation/g1", FeedTopics: feeds,
		},
		EventType: "conversation.deleted",
		Data:      map[string]interface{}{"conversation_id": "g1"},
		IDs:       map[string]string{"conversation_id": "g1"},
		DeletedAt: "2026-10-23T12:00:00.000Z",
	}
}

func TestGroupChange_theCommitRecordsEveryCopyItOwesInOneStatement(t *testing.T) {
	ResetHost()
	Host.TxResults = []string{TxAuto}
	change := fiftyMemberChange()

	if _, _, err := change.Commit(); err != nil {
		t.Fatal(err)
	}

	ops := CommitWith(t, "INSERT INTO fanout_owed")
	n := 0
	for _, op := range ops {
		// The feeds' statement; the release job a delete owes is
		// a statement of its own, named for the group's avatar owner.
		if strings.Contains(op.SQL, "SELECT DISTINCT ?, ?, t.topic") && op.Args[1] == "g1" {
			n++
			if strings.Count(op.SQL, "(?)") != 50 {
				t.Fatalf("one row per feed owed; got %s", op.SQL[:200])
			}
			// The vanish's key and the group as its part: a retried vanish
			// delivers it, whichever group.
			if op.Args[0] != "vanish-key" || op.Args[1] != "g1" {
				t.Fatalf("owed under the vanish's key, the group its part; args %v", op.Args[:2])
			}
		}
	}
	if n != 1 {
		t.Fatalf("every owed copy in ONE statement, whatever the group's size; got %d", n)
	}
}

func TestGroupChange_wakesWhatItAppendedToAndAFailedClaimStaysOwed(t *testing.T) {
	ResetHost()
	change := fiftyMemberChange()
	rows := make([]string, 0, 60)
	for i := 0; i < 60; i++ {
		rows = append(rows, `{"part":"g1","topic":"user/m-`+string(rune('a'+i%26))+string(rune('a'+i/26))+
			`/feed","kind":"wake","event_type":"conversation.deleted","data":"","ids":"{}"}`)
	}
	Host.QueryResults = []string{`{"rows":[` + strings.Join(rows, ",") + `]}`}
	// The first of two chunks fails.
	Host.TxResults = []string{``, TxAuto}

	err := change.Deliver()

	// MUTATION: a failed claim taken for sent — the members' devices never
	// woken, and the vanish answered done.
	if err == nil {
		t.Fatal("a claim that did not land is an error, for the caller to answer retryably")
	}
	if len(Host.TxOps) != 1 || !strings.Contains(Host.TxOps[0], "DELETE FROM fanout_owed") {
		t.Fatalf("the first claim that fails stops the rest, left owed; got %d", len(Host.TxOps))
	}
}

func TestResolveOwnedGroups_firstDeliversWhatAnEarlierRunStillOwes(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`{"rows":[{"part":"g0","topic":"user/m-1/feed","kind":"wake","event_type":"conversation.deleted",` +
			`"data":"","ids":"{\"conversation_id\":\"g0\"}"}]}`,
		`[]`, // owns nothing more
	}
	Host.TxResults = []string{TxAuto}

	if _, _, err := ResolveOwnedGroups("owner", "t", "vanish-key"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the drain removed — what a vanish that stopped owed is lost.
	if got := ArgsOf(CommitWith(t, "DELETE FROM fanout_owed"), "DELETE FROM fanout_owed"); !strings.Contains(got, "vanish-key") ||
		!strings.Contains(got, "g0") {
		t.Fatalf("the earlier run's owed wake is sent first; got %s", got)
	}
}

func TestGroupChange_aHugeGroupsOwedRowsStayUnderTheParameterLimit(t *testing.T) {
	// A paid group has no member cap; one statement for every member failed
	// the change's own commit past ~3,600.
	feeds := make([]string, 2500)
	for i := range feeds {
		feeds[i] = "user/m-" + string(rune('a'+i%26)) + string(rune('a'+(i/26)%26)) + string(rune('a'+i/676)) + "/feed"
	}
	ops := oweToOps("vanish-key", "conversation/g1",
		Copy{Kind: CopyEvent, EventType: "conversation.owner-changed", Stamp: StampServerSeq}, feeds, Cond{"1", nil})

	if len(ops) != 3 {
		t.Fatalf("2500 rows in statements of at most 1000; got %d", len(ops))
	}
	for i, op := range ops {
		if len(op.Args) > 1100 {
			t.Fatalf("statement %d binds %d parameters", i, len(op.Args))
		}
	}
}

// The seq a group change answers is the one its commit
// recorded, once, on its part's own record — never the topic's next_seq read
// after the commit, nor a participant row another commit may have stamped
// again by then.
func TestGroupChange_answersTheSeqItsCommitStamped(t *testing.T) {
	ResetHost()
	Host.TxResults = []string{TxAuto}
	Host.TxReadRows = map[string]string{"AS next_seq, applied FROM idempotency_log": `[{"next_seq":7,"applied":1}]`}
	change := fiftyMemberChange()

	seq, _, err := change.Commit()

	// MUTATION: SeqFetchOp(ConvTopic) — answers the topic's AutoSeq, 9.
	if err != nil || seq != 7 {
		t.Fatalf("the seq the commit stamped; seq=%d err=%v", seq, err)
	}
	// Its part record, written once, under the vanish's key and the group.
	if got := ArgsOf(CommitWith(t, "'account.vanish.group'"), "'account.vanish.group'"); !strings.Contains(got, "vanish-key#g1") {
		t.Fatalf("the part's record is the vanish's key and the group; got %s", got)
	}
}

func TestGroupChange_aGroupNoLongerTheOwnersChangesNothingAndOwesNothing(t *testing.T) {
	ResetHost()
	Host.TxResults = []string{TxAutoRefused}
	change := fiftyMemberChange()
	change.Owner = "owner"

	seq, applied, err := change.Commit()

	// MUTATION: the change unguarded — a hand-over from the owner's other
	// device lands first, and the vanish announces a successor the server
	// never made.
	if err != nil || applied || seq != 0 {
		t.Fatalf("not applied, no seq, no error; seq=%d applied=%v err=%v", seq, applied, err)
	}
	ops := CommitWith(t, "'account.vanish.group'")
	if got := SQLOf(ops, "'account.vanish.group'"); !strings.Contains(got, "created_by = ?") {
		t.Fatalf("the part's record decides on the group still being the owner's; got %s", got)
	}
	for _, op := range ops {
		if (strings.Contains(op.SQL, "UPDATE conversation") || strings.Contains(op.SQL, "INSERT INTO fanout_owed") ||
			strings.HasPrefix(strings.TrimSpace(op.SQL), "INSERT INTO events")) &&
			!strings.Contains(op.SQL, "idempotency_log WHERE key = ? AND applied = 1") && !strings.Contains(op.SQL, "FROM fanout_owed") {
			t.Fatalf("every statement is held to the part's record; not %s", op.SQL)
		}
	}
}

func TestResolveOwnedGroups_aSuccessorWhoLeftMeanwhileMakesTheVanishRunAgain(t *testing.T) {
	ResetHost()
	Host.QueryResults = reads(
		[]string{nothingOwed},
		[]string{`[{"conversation_id":"g1"}]`, `[{"user_id":"a-2"}]`},
		tierReads("VIP"),
		[]string{`[{"user_id":"a-2"}]`}, // the audience
		[]string{`[{"c":1}]`},           // still the owner's
	)
	// The successor left between the read and the commit: the part refused.
	Host.TxResults = []string{TxAutoRefused}

	handed, deleted, err := ResolveOwnedGroups("owner", "2026-10-05T12:00:00.000Z", "vanish-key")

	// MUTATION: a refused part taken for "no longer the owner's" — the group
	// stays the vanished owner's, with no one to hand it on.
	if err == nil || !strings.Contains(err.Error(), "successor is no longer an admin") || handed != 0 || deleted != 0 {
		t.Fatalf("retryable, nothing counted; handed=%d deleted=%d err=%v", handed, deleted, err)
	}
	// MUTATION: its refused part record kept — the next send breaks on it,
	// and only the one after decides the group.
	if !Executed("DELETE FROM idempotency_log WHERE key = ? AND op = 'account.vanish.group'") {
		t.Fatalf("its part record cleared for the next send; executes %v", Host.Executes)
	}
}

func TestResolveOwnedGroups_aGroupHandedOverMeanwhileIsNotTheVanishs(t *testing.T) {
	ResetHost()
	Host.QueryResults = reads(
		[]string{nothingOwed},
		[]string{`[{"conversation_id":"g1"}]`, `[{"user_id":"a-2"}]`},
		tierReads("VIP"),
		[]string{`[{"user_id":"a-2"}]`},
		[]string{`[{"c":0}]`}, // another's now
	)
	Host.TxResults = []string{TxAutoRefused}

	handed, deleted, err := ResolveOwnedGroups("owner", "2026-10-05T12:00:00.000Z", "vanish-key")

	if err != nil || handed != 0 || deleted != 0 {
		t.Fatalf("skipped, nothing counted; handed=%d deleted=%d err=%v", handed, deleted, err)
	}
}

// A group a vanish deletes releases its public avatar as a deleted group does: the job a replaced avatar owes, in the delete's own commit, held
// to the part's record — so a group the vanish no longer owned owes nothing.
func TestGroupChange_aDeleteOwesTheReleaseOfTheGroupsAvatarAndAHandOverDoesNot(t *testing.T) {
	jobOf := func(c GroupChange) []TxOp {
		ResetHost()
		Host.TxResults = []string{TxAuto}
		if _, _, err := c.Commit(); err != nil {
			t.Fatal(err)
		}
		var jobs []TxOp
		for _, op := range CommitWith(t, "INSERT INTO fanout_owed") {
			if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && strings.Contains(fmt.Sprint(op.Args), JobUnpinSuperseded) {
				jobs = append(jobs, op)
			}
		}
		return jobs
	}

	deletion := fiftyMemberChange()
	jobs := jobOf(deletion)
	// MUTATION: the vanish's deletion not owing the release — the avatar of a
	// group deleted with its owner stays pinned for good.
	if len(jobs) != 1 {
		t.Fatalf("one release job in the delete's commit; got %d", len(jobs))
	}
	args := fmt.Sprint(jobs[0].Args)
	if !strings.Contains(args, "vanish-key") || !strings.Contains(args, `{"owner":"conversation:g1"}`) ||
		!strings.Contains(args, "job") || strings.Contains(args, "Qm") {
		t.Fatalf("owed under the vanish's key, naming the group as owner and never a file; got %s", args)
	}
	// MUTATION: the job not held to the part's record — a group that was no
	// longer the owner's when the commit began owes a release for a group that
	// still shows its avatar (harmless to the job, which re-reads, but owed
	// outside the change it belongs to).
	if !strings.Contains(jobs[0].SQL, "idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatalf("held to the part's record; got %s", jobs[0].SQL)
	}

	handOver := fiftyMemberChange()
	handOver.EventType = "conversation.owner-changed"
	if jobs := jobOf(handOver); len(jobs) != 0 {
		t.Fatalf("a group handed over still shows its avatar: no release; got %d", len(jobs))
	}
}

// A delete names its instant, the one fact that tells the join
// requests it closed (requestEndsOfDeleteOps). Without it, it commits nothing.
func TestGroupChange_aDeleteWithNoInstantCommitsNothing(t *testing.T) {
	ResetHost()
	Host.TxResults = []string{TxAuto}
	change := fiftyMemberChange()
	change.DeletedAt = ""

	// MUTATION: the check dropped — a delete whose requesters are never told
	// their request is over.
	if _, applied, err := change.Commit(); err == nil || applied || len(Host.TxOps) != 0 {
		t.Fatalf("refused before any commit; applied=%v err=%v commits=%d", applied, err, len(Host.TxOps))
	}
}

// The audience of a whole-group change is read without the requests.
func TestGroupAudienceFor_readsNoJoinRequest(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[]`}
	if _, ok := GroupAudienceFor("g1", "owner"); !ok || len(Host.Queries) != 1 {
		t.Fatalf("one read; got %v", Host.Queries)
	}
	// MUTATION: the read without the request condition.
	if q := Host.Queries[0].Query; !strings.Contains(q, "p.left_at IS NULL AND NOT "+JoinRequestRowSQL("p")) {
		t.Fatalf("the audience leaves join requests out; got %s", q)
	}
}
