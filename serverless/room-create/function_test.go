//go:build !wasip1

// room.create runs once, however often the outbox sends it: one commit holds the room, its conversation, its
// members, its events on both its axes, every copy it owes and its record; a
// request found recorded is answered as it was.
//
// A room is an archive, as its parent is: the server holds no other model
// (migration 0212). A room of a private group is refused by name — the
// group is the members' own — and the insert names 'archive' itself, because the
// column default is the model the schema's trigger refuses.
//
// RULE FOR THIS FILE: every assertion traces to those contracts. The SQL that
// decides something — the members the room is born with, the room's own seq,
// the copies — is executed in tests/specs/room-create-sql.test.ts.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const roomBody = `{"room_id":"room-1","conversation_id":"room-conv","parent_group_id":"group-1",` +
	`"name":"R","created_by":"user-1","created_at":"2026-09-23T10:00:00.000Z"}`

const finished = `[{"user_id":"user-1","is_active":1}]`

func decoded(t *testing.T, body string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// script is what a room create reads before its commit — the caller, no
// record, an admin of the parent, the parent's model — and, after it, nothing
// left owed.
func script(parentModel string) []string {
	return []string{finished, oh.NoRecord, `[{"role":"OWNER"}]`, parentModel, oh.NothingOwed}
}

func create(t *testing.T, parentModel string, tx ...string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	oh.Host.QueryResults = script(parentModel)
	oh.Host.TxResults = tx
	return oh.RunMain(t, main, roomBody)
}

// conversationInsertArgs: the args of the room's INSERT INTO conversations, in
// the room's commit; "" when no such commit was sent.
func conversationInsertArgs(t *testing.T) string {
	t.Helper()
	for _, raw := range oh.WriteTxs(t) {
		if strings.Contains(raw, "INSERT INTO conversations") {
			return oh.ArgsOf(oh.CommitWith(t, "INSERT INTO conversations"), "INSERT INTO conversations")
		}
	}
	return ""
}

func TestRoomCreate_isOneCommitAnsweredAtTheParentsRecordedSeq(t *testing.T) {
	ack := create(t, `[{"crypto_model":"archive"}]`, oh.TxAuto)

	// MUTATION: any part — the room's conversation, its link, its members, an
	// event, the copies, the record — written outside the commit: a failure in
	// between leaves a room half-made, and its retry, answered from a record,
	// never finishes it.
	ops := oh.CommitWith(t, "INSERT INTO conversations", "INSERT INTO group_rooms",
		"INSERT INTO conversation_participants", "INSERT INTO events", "INSERT INTO fanout_owed",
		"INSERT INTO commit_marks", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("room.create", "user-1", oh.RequestKey("room-1", "room-conv", "group-1"))) {
		t.Fatalf("the record is the caller's own key, naming the room, its conversation and its parent; got %s", got)
	}
	// MUTATION: the digest taken of a part of the request — another room sent
	// under these ids is answered as this one's success.
	digest, _ := oh.RequestDigest(decoded(t, roomBody))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, digest) {
		t.Fatalf("the record holds the digest of the request as decoded; got %s", got)
	}
	// MUTATION: the answer at the room's seq, or at the parent's read after the
	// commit — the room entity's version is the parent's, as its record holds.
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) ||
		!strings.Contains(ack, `"room_id":"room-1"`) || !strings.Contains(ack, `"conversation_id":"room-conv"`) {
		t.Fatalf("the room is answered with the seq its record holds; got %s", ack)
	}
	if !oh.HomeWakeOwed(ops, "conversation/group-1") ||
		!strings.Contains(oh.ArgsOf(ops, "SELECT ?, ?, ?, 'wake'"), oh.HomePart+" conversation/group-1 room.created ") {
		t.Fatalf("the commit owes the parent's topic its room.created wake; ops were %v", ops)
	}
}

// The ids are the client's. Inserted DO NOTHING, a room
// created over another account's conversation id wrote this group's members
// into that conversation and announced it to them.
func TestRoomCreate_insertsTheClientsIdsPlainly(t *testing.T) {
	create(t, `[{"crypto_model":"archive"}]`, oh.TxAuto)

	ops := oh.CommitWith(t, "INSERT INTO conversations")
	// MUTATION: ON CONFLICT DO NOTHING back on the conversation, the room link
	// or the members.
	for _, f := range []string{"INSERT INTO conversations", "INSERT INTO group_rooms", "INSERT INTO conversation_participants"} {
		if sql := oh.SQLOf(ops, f); strings.Contains(sql, "ON CONFLICT") {
			t.Fatalf("an id the client chose is inserted plainly: %s", sql)
		}
	}
}

func TestRoomCreate_anIdAnotherRowHoldsIsRefusedTakenAndAnnouncesNothing(t *testing.T) {
	// Learn where the conversation's insert stands, then fail the commit there
	// as the host does when another row holds the id.
	create(t, `[{"crypto_model":"archive"}]`, oh.TxAuto)
	at := indexOf(oh.CommitWith(t, "INSERT INTO conversations"), "INSERT INTO conversations")

	ack := create(t, `[{"crypto_model":"archive"}]`, constraintAt(at))

	// MUTATION: the conversation's insert placed outside the change — a
	// constraint there is this code's fault, answered as storage, never as the
	// client's id taken.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, `"taken"`) || strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("an id another row holds is refused CONFLICT taken, for good; got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced; publishes %v", oh.Host.Publishes)
	}
}

// One statement, whatever the group's size: a statement — and a role
// read — per member made a big group's room a commit over the host's 100.
func TestRoomCreate_theMembersAreOneStatementAndEachIsAMemberOfTheRoom(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	oh.Host.QueryResults = script(`[{"crypto_model":"archive"}]`)
	oh.Host.TxResults = []string{oh.TxAuto}

	oh.RunMain(t, main, roomBody)

	ops := oh.CommitWith(t, "INSERT INTO conversation_participants")
	// MUTATION: the member list read before the commit and a row written per
	// member — the members it names may have changed by the commit, and the
	// commit grows with the group.
	if n := strings.Count(oh.ArgsOf(ops, "INSERT INTO conversation_participants"), "["); n != 2 {
		t.Fatalf("one participant statement; got %s", oh.ArgsOf(ops, "INSERT INTO conversation_participants"))
	}
	sql := oh.SQLOf(ops, "INSERT INTO conversation_participants")
	if !strings.Contains(sql, "SELECT") {
		t.Fatalf("the members are selected from the group in the statement; got %s", sql)
	}
	// MUTATION: the group's role copied onto the room row — a second
	// fact about the same right, stale the moment the group promotes or demotes
	// the member. A room row says the member is in the room, MEMBER always;
	// the right is the group's row (IsAdmin).
	if strings.Contains(sql, "g.role") || !strings.Contains(sql, "g.user_id, 'MEMBER'") {
		t.Fatalf("every room row is a MEMBER's, whatever the member's role in the group; got %s", sql)
	}
	// MUTATION: a role read per member before the commit.
	if len(oh.Host.Queries) != 5 {
		t.Fatalf("no read per member before the commit; queries %v", oh.Host.Queries)
	}
}

func TestRoomCreate_theRoomsOwnTopicCarriesItsCreation(t *testing.T) {
	create(t, `[{"crypto_model":"archive"}]`, oh.TxAuto)

	ops := oh.CommitWith(t, "INSERT INTO commit_marks")
	// MUTATION: the room's seq allocated with no event behind it — a seq its
	// rows record that no device can fetch.
	if args := oh.ArgsOf(ops, "INSERT INTO commit_marks"); !strings.Contains(args, "room-conv") {
		t.Fatalf("the room's own conversation is the one marked; got %s", args)
	}
	found := false
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO events") && strings.Contains(op.SQL, "commit_marks") {
			found = found || strings.Contains(oh.ArgsOf([]oh.TxOp{op}, "INSERT INTO events"), "conversation.created")
		}
	}
	if !found {
		t.Fatal("the room's own topic carries conversation.created at the seq its rows record")
	}
	// MUTATION: the members stamped with the parent's seq.
	if sql := oh.SQLOf(ops, "INSERT INTO conversation_participants"); !strings.Contains(sql, "s.next_seq") ||
		!strings.Contains(sql, "commit_marks") {
		t.Fatalf("the members record the room's own seq; got %s", sql)
	}
}

func TestRoomCreate_aRoomOfAPublicGroupIsAnArchiveLikeItsParent(t *testing.T) {
	create(t, `[{"crypto_model":"archive"}]`, oh.TxAuto)

	// The column default is 'sender-keys', which the schema's trigger refuses
	// (migration 0212): the insert names the model itself.
	if sql := oh.SQLOf(oh.CommitWith(t, "INSERT INTO conversations"), "INSERT INTO conversations"); !strings.Contains(sql, "'archive'") {
		t.Fatalf("a room of a public group is an archive; got %s", sql)
	}
}

func TestRoomCreate_aRoomOfAPrivateGroupIsRefusedByNameAndWritesNothing(t *testing.T) {
	ack := create(t, `[{"crypto_model":"sender-keys"}]`, oh.TxAuto)

	// MUTATION: the parent's model not judged - the schema's trigger would
	// refuse the insert as a storage failure, and a room is half-announced.
	if !strings.Contains(ack, `"code":"PRIVATE_GROUP_NOT_ON_SERVER"`) || !strings.Contains(ack, `"retryable":false`) {
		t.Fatalf("a private group's room is refused for good, by name; got %s", ack)
	}
	if args := conversationInsertArgs(t); args != "" {
		t.Fatalf("nothing may be inserted; args were %s", args)
	}
}

func TestRoomCreate_refusesWhenTheParentCannotBeRead(t *testing.T) {
	// Refuse rather than default. A room whose parent cannot be read is a room
	// whose bargain we do not know, and guessing it either conceals a public
	// group's history or exposes a private one's — so there is no safe guess,
	// only a wrong one in each direction.
	ack := create(t, `[]`, oh.TxAuto)

	// MUTATION: a missing parent defaulted to 'sender-keys'.
	if !strings.Contains(ack, "STORAGE_ERROR") {
		t.Fatalf("an unreadable parent model must refuse the create; ack was %s", ack)
	}
	if args := conversationInsertArgs(t); args != "" {
		t.Fatalf("nothing may be inserted when the parent model is unknown; args were %s", args)
	}
}

// THE HALF THE OLD TESTS DID NOT COVER, which is why the bug shipped: they
// asserted the room ROW was created with the parent's model and said nothing
// about what the room's members are TOLD. The announcement is now the row as
// the commit wrote it, so it carries every column the row has.
func TestRoomCreate_announcesTheRoomsConversationFromItsRow(t *testing.T) {
	create(t, `[{"crypto_model":"archive"}]`, oh.TxAuto)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed")
	// MUTATION: the conversation.created payload a hand-written map — a column
	// it forgets is a column no member's row has.
	found := false
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && strings.Contains(op.SQL, "rc.crypto_model") {
			found = found || strings.Contains(oh.ArgsOf([]oh.TxOp{op}, "INSERT INTO fanout_owed"), "conversation.created")
		}
	}
	if !found {
		t.Fatal("every member's feed is owed the room's conversation built from its row, crypto_model with it")
	}
}

func TestRoomCreate_aRequestMadeAlreadyIsAnsweredAsItWasEvenByAnAdminNoLongerOne(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, roomBody), true, 4, `{"result":{"room_id":"room-1","server_seq":4}}`),
		oh.NothingOwed,
		`[]`, // were the admin gate read, the caller is no admin any more
	}

	ack := oh.RunMain(t, main, roomBody)

	// MUTATION: the record read removed, or put back behind the admin gate.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) ||
		!strings.Contains(ack, `"room_id":"room-1"`) {
		t.Fatalf("a replay is answered as done with the recorded seq; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 || len(oh.Host.Executes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v executes=%v",
			oh.Host.TxOps, oh.Host.Publishes, oh.Host.Executes)
	}
}

func TestRoomCreate_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	other := decoded(t, roomBody)
	other.Name = "Another"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, other, true, 4, `{"result":{"room_id":"room-1","server_seq":4}}`),
		`[{"role":"OWNER"}]`, `[{"crypto_model":"archive"}]`, oh.NothingOwed} // the rest would create
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, roomBody)

	// MUTATION: BeginWrite's answer not heeded — the CONFLICT said, and the
	// room created anyway under a key another request holds.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing; got %s", ack)
	}
}

// Keyed on the room id alone, the same id resent
// naming another conversation or another group was answered as the first
// room. Each changes the key, so the resend is judged as the new room it is:
// refused to a non-admin of that group.
func TestRoomCreate_theKeyNamesEveryFieldOfTheRoom(t *testing.T) {
	for name, c := range map[string]struct{ body, key string }{
		"another conversation": {strings.Replace(roomBody, `"room-conv"`, `"dm-1"`, 1),
			oh.RequestKey("room-1", "dm-1", "group-1")},
		"another parent": {strings.Replace(roomBody, `"group-1"`, `"group-2"`, 1),
			oh.RequestKey("room-1", "room-conv", "group-2")},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "user-1"
		oh.Host.QueryResults = []string{finished, oh.NoRecord, `[]`} // no record; no admin of it

		ack := oh.RunMain(t, main, c.body)

		// MUTATION: a field dropped from the key.
		if !strings.Contains(oh.Host.Queries[1].Args, oh.RecordKey("room.create", "user-1", c.key)) {
			t.Fatalf("%s: the record is read under the key naming it; got %v", name, oh.Host.Queries)
		}
		if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: a new room is judged by the admin gate and writes nothing; got %s", name, ack)
		}
	}
}

func TestRoomCreate_aRecordReadThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	// The record read fails; every read after it answers, so only failing
	// closed stops the write.
	oh.Host.QueryResults = []string{finished, ``, `[{"role":"OWNER"}]`, `[{"crypto_model":"archive"}]`, oh.NothingOwed}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, roomBody)

	// MUTATION: BeginWrite's answer not heeded — a failed read taken for "not
	// made", and the room created again.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-tell is retryable and writes nothing; got %s", ack)
	}
}

func TestRoomCreate_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	ack := create(t, `[{"crypto_model":"archive"}]`) // no transaction answer: the commit fails

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("a failed commit is refused retryably; got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("nothing is announced for a room that did not commit; publishes %v", oh.Host.Publishes)
	}
}

func TestRoomCreate_everyGateStillRefuses(t *testing.T) {
	for name, c := range map[string]struct {
		body, want string
		reads      []string
	}{
		"no admin of the parent": {roomBody, `"AUTH_FORBIDDEN"`, []string{finished, oh.NoRecord, `[]`}},
		"created for another":    {strings.Replace(roomBody, `"created_by":"user-1"`, `"created_by":"user-2"`, 1), `"AUTH_FORBIDDEN"`, []string{finished}},
		"no name":                {strings.Replace(roomBody, `"name":"R"`, `"name":""`, 1), `"VALIDATION_FAILED"`, nil},
		"no time":                {strings.Replace(roomBody, `"created_at":"2026-09-23T10:00:00.000Z"`, `"created_at":""`, 1), `"VALIDATION_FAILED"`, nil},
		"an unfinished account":  {roomBody, `"ok":false`, []string{`[{"user_id":"user-1","is_active":0}]`}},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "user-1"
		oh.Host.QueryResults = c.reads

		ack := oh.RunMain(t, main, c.body)

		// MUTATION: each gate removed in turn.
		if !strings.Contains(ack, c.want) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused %s and nothing written; got %s", name, c.want, ack)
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

// The caller is still an owner or admin of the parent group as
// the commit starts — a demotion landing after the read creates no room — and
// every statement of the room waits on it (executed in
// tests/specs/room-create-sql.test.ts).
func TestRoomCreate_b6_theCallersRoleIsTheCommitsGuard(t *testing.T) {
	create(t, `[{"crypto_model":"archive"}]`, oh.TxAuto)

	ops := oh.CommitWith(t, "INSERT INTO conversations")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: Unguarded again — the read is the only gate.
	if !strings.Contains(oh.GuardOf(ops), "gr.role IN ('OWNER', 'ADMIN')") || record == "" ||
		!strings.Contains(oh.ArgsOf(ops, "INSERT INTO idempotency_log"), oh.ReasonNotAnAdmin) {
		t.Fatalf("the guard asks the caller's role and names its miss: %s", record)
	}
	// MUTATION: an insert not held back — a refused create still makes the room.
	for _, f := range []string{"INSERT INTO conversations", "INSERT INTO group_rooms"} {
		if sql := oh.SQLOf(ops, f); !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
			t.Fatalf("%s runs only where the guard held: %s", f, sql)
		}
	}
}

// A room's fields are bounded before anything is read.
func TestRoomCreate_b9_aFieldPastItsBoundIsRefusedBeforeAnyRead(t *testing.T) {
	for name, b := range map[string]string{
		"a long name":        strings.Replace(roomBody, `"name":"R"`, `"name":"`+strings.Repeat("x", oh.GroupNameMaxRunes+1)+`"`, 1),
		"a long description": strings.Replace(roomBody, `"name":"R"`, `"name":"R","description":"`+strings.Repeat("x", oh.GroupDescriptionMaxRunes+1)+`"`, 1),
		"a long emoji":       strings.Replace(roomBody, `"name":"R"`, `"name":"R","emoji":"`+strings.Repeat("x", oh.RoomEmojiMaxBytes+1)+`"`, 1),
		"a sort order far":   strings.Replace(roomBody, `"name":"R"`, `"name":"R","sort_order":2000000`, 1),
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "user-1"
		oh.Host.QueryResults = script(`[{"crypto_model":"archive"}]`)
		oh.Host.TxResults = []string{oh.TxAuto}
		ack := oh.RunMain(t, main, b)
		// MUTATION: no bound — the room's row rides every member's feed at any size.
		if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused, nothing written; got %s", name, ack)
		}
	}
}

// postingAdminsOnlyArg is the value the room's INSERT INTO group_rooms writes
// for who may post in it: the arg at the column's own place in the insert's
// column list (every column before server_seq takes one `?`, in order).
func postingAdminsOnlyArg(t *testing.T) interface{} {
	t.Helper()
	ops := oh.CommitWith(t, "INSERT INTO group_rooms")
	for _, op := range ops {
		if !strings.Contains(op.SQL, "INSERT INTO group_rooms") {
			continue
		}
		open := strings.Index(op.SQL, "(")
		close := strings.Index(op.SQL, ")")
		if open < 0 || close < open {
			t.Fatalf("the room's insert names its columns: %s", op.SQL)
		}
		for i, col := range strings.Split(op.SQL[open+1:close], ",") {
			if strings.TrimSpace(col) == "posting_admins_only" {
				if i >= len(op.Args) {
					t.Fatalf("no arg for the column at %d: %v", i, op.Args)
				}
				return op.Args[i]
			}
		}
		// MUTATION: the column dropped from the insert — the room is born open.
		t.Fatalf("the room's insert names who may post: %s", op.SQL)
	}
	t.Fatal("no room insert")
	return nil
}

func createWith(t *testing.T, parentModel, flag string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "user-1"
	oh.Host.QueryResults = script(parentModel)
	oh.Host.TxResults = []string{oh.TxAuto}
	return oh.RunMain(t, main, strings.Replace(roomBody, `"name":"R"`, `"name":"R","posting_admins_only":`+flag, 1))
}

// A room of a public group may be born read only, in the very insert that
// creates it: no update after it, in which a member could post.
func TestRoomCreate_aRoomBornReadOnlyIsWrittenSoInItsOwnInsert(t *testing.T) {
	for _, flag := range []string{`1`, `true`} {
		ack := createWith(t, `[{"crypto_model":"archive"}]`, flag)
		if !strings.Contains(ack, `"ok":true`) {
			t.Fatalf("%s: created; got %s", flag, ack)
		}
		// MUTATION: the flag dropped from the insert — the room is born open.
		if got := postingAdminsOnlyArg(t); got != float64(1) {
			t.Fatalf("%s: written as 1; got %v", flag, got)
		}
		// MUTATION: a second commit (create, then update) — a member posts in between.
		if len(oh.Host.TxOps) != 1 {
			t.Fatalf("%s: one commit; got %d", flag, len(oh.Host.TxOps))
		}
	}
}

// A request that names nothing (an older build) or says 0 creates the room
// open to every member.
func TestRoomCreate_aRoomIsOpenByDefault(t *testing.T) {
	create(t, `[{"crypto_model":"archive"}]`, oh.TxAuto)
	// MUTATION: the default taken as read only — every new room closed to members.
	if got := postingAdminsOnlyArg(t); got != float64(0) {
		t.Fatalf("an absent flag is 0; got %v", got)
	}
	for _, flag := range []string{`0`, `false`, `null`} {
		createWith(t, `[{"crypto_model":"archive"}]`, flag)
		if got := postingAdminsOnlyArg(t); got != float64(0) {
			t.Fatalf("%s is 0; got %v", flag, got)
		}
	}
}

// The flag is a flag: anything else is refused by name before anything is read.
func TestRoomCreate_whoMayPostIsAFlagOrRefused(t *testing.T) {
	for _, bad := range []string{`"1"`, `2`, `"true"`, `{}`} {
		ack := createWith(t, `[{"crypto_model":"archive"}]`, bad)
		// MUTATION: the value not checked — a string written to the column.
		if !strings.Contains(ack, `"VALIDATION_FAILED"`) || !strings.Contains(ack, `"field":"posting_admins_only"`) ||
			len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s is no flag; got %s", bad, ack)
		}
	}
}

// A private group's room is never created here, read only or not: its rooms are
// the group's signed state, which holds no posting rule.
func TestRoomCreate_aReadOnlyRoomOfAPrivateGroupIsRefusedByName(t *testing.T) {
	ack := createWith(t, `[{"crypto_model":"sender-keys"}]`, `1`)
	if !strings.Contains(ack, `"code":"PRIVATE_GROUP_NOT_ON_SERVER"`) || !strings.Contains(ack, `"retryable":false`) {
		t.Fatalf("refused for good, by name; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing written; got %v", oh.Host.TxOps)
	}
}

// HOW MANY ROOMS A GROUP HOLDS is held in the room's own commit: a statement after
// the room's row counts the group's rooms against oh.PublicGroupMaxRooms and fails
// on the room's key past it, answered CONFLICT room_limit, for good.
func TestRoomCreate_theGroupsRoomsAreHeldToTheirLimitInTheCommit(t *testing.T) {
	create(t, `[{"crypto_model":"archive"}]`, oh.TxAuto)
	ops := oh.CommitWith(t, "INSERT INTO group_rooms SELECT * FROM group_rooms")
	at := indexOf(ops, "INSERT INTO group_rooms SELECT * FROM group_rooms")
	// MUTATION: the statement dropped — one admin makes rooms without end.
	if at < 0 || !strings.Contains(fmt.Sprint(ops[at].Args), fmt.Sprint(oh.PublicGroupMaxRooms)) {
		t.Fatalf("the rooms limit is a statement of the commit; ops %v", ops)
	}
	if oh.PublicGroupMaxRooms != 20 {
		t.Fatalf("20 rooms a group")
	}
	// MUTATION: answered as an id taken.
	ack := create(t, `[{"crypto_model":"archive"}]`, constraintAt(at))
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, oh.ReasonRoomLimit) ||
		!strings.Contains(ack, `"retryable":false`) {
		t.Fatalf("past the rooms limit is refused by name, for good; got %s", ack)
	}
}
