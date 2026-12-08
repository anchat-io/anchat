//go:build !wasip1

// room.update writes the room fields a request names and keeps the others; a
// key outside its columns writes nothing. The UPDATE is one statement over
// every column (oh.SparseSet), which the server SQL lint reads from the source; this test holds what its arguments do.
//
// room.update runs once, however often the
// outbox sends it. One commit holds the edit, its event on the parent topic,
// the copies every member's feed is owed and its record; the edit applies only
// while the room is there, and a request found recorded is answered as it was.
//
// RULE FOR THIS FILE: every assertion traces to those contracts. The guard and
// the copies' audience are executed in tests/specs/room-update-sql.test.ts.
package main

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const body = `{"room_id":"room-1","nonce":"n-1","changes":{"name":"Lobby"},"base_seq":7}`

const finished = `[{"user_id":"user-1","is_active":1}]`

const room = `[{"conversation_id":"room-conv","parent_group_id":"group-1"}]`

func decoded(t *testing.T, b string) request {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(b), &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// edit runs `b` past every gate — the caller, no record, the room, an admin
// of its group — with the commit answered `tx` (none: it fails), and nothing
// left owed after it.
func edit(t *testing.T, b string, tx ...string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, room, `[{"role":"OWNER"}]`, oh.NothingOwed}
	oh.Host.TxResults = tx
	return oh.RunMain(t, main, b)
}

func TestRoomUpdate_writesTheNamedFieldsAndKeepsTheRest(t *testing.T) {
	changes := map[string]interface{}{"name": "Lobby", "conversation_id": "elsewhere"}
	raw, _ := json.Marshal(map[string]interface{}{"room_id": "room-1", "nonce": "n-1", "changes": changes, "base_seq": 7})

	edit(t, string(raw), oh.TxAuto)

	ops := oh.CommitWith(t, "UPDATE group_rooms SET")
	update := ops[indexOf(ops, "UPDATE group_rooms SET")]
	// MUTATION: a request's own key spliced into the SET.
	if strings.Contains(update.SQL, "conversation_id =") {
		t.Fatalf("a field outside the columns reached the UPDATE: %s", update.SQL)
	}
	var want []interface{}
	for _, c := range columns {
		if c == "name" {
			want = append(want, float64(1), "Lobby")
		} else {
			want = append(want, float64(0), nil)
		}
	}
	// The row keeps the version it is announced at: the parent topic's seq.
	want = append(want, "conversation/group-1", "room-1", oh.RecordKey("room.update", "user-1", oh.RequestKey("room-1", "update", "n-1")))
	if !reflect.DeepEqual(update.Args, want) {
		t.Fatalf("args %v, want %v", update.Args, want)
	}
}

func TestRoomUpdate_isOneCommitAnsweredAtItsRecordedSeq(t *testing.T) {
	ack := edit(t, body, oh.TxAuto)

	// MUTATION: the record, the event or the copies outside the edit's commit —
	// a failure in between leaves the edit unrecorded, or unannounced for good.
	ops := oh.CommitWith(t, "UPDATE group_rooms SET", "INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	// MUTATION: the key not scoped to the caller, or missing the nonce.
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("room.update", "user-1", oh.RequestKey("room-1", "update", "n-1"))) {
		t.Fatalf("the record is this caller's edit of this room under this nonce, got %s", got)
	}
	// MUTATION: the digest taken of a part of the request — another edit under
	// this nonce is answered as this one's success.
	digest, _ := oh.RequestDigest(decoded(t, body))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, digest) {
		t.Fatalf("the record holds the digest of the request as decoded; got %s", got)
	}
	// MUTATION: the edit or its event without the guard's condition — a
	// refused edit writes or announces anyway.
	for _, f := range []string{"UPDATE group_rooms SET", "INSERT INTO events", "INSERT INTO fanout_owed"} {
		if sql := oh.SQLOf(ops, f); !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
			t.Fatalf("%s is written only where the edit applies: %s", f, sql)
		}
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("answered at the seq its record holds, got %s", ack)
	}
	if !oh.HomeWakeOwed(ops, "conversation/group-1") {
		t.Fatalf("the commit owes the parent topic its wake; ops were %v", ops)
	}
	// MUTATION: the room read back after the commit to build the announcement.
	for _, q := range oh.Host.Queries[4:] {
		if strings.Contains(q.Query, "group_rooms") {
			t.Fatalf("nothing is read back after the commit: %s", q.Query)
		}
	}
}

func TestRoomUpdate_theEditAppliesOnlyWhileTheRoomIsThere(t *testing.T) {
	ack := edit(t, body, oh.TxAutoRefused)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	// MUTATION: the guard dropped — an edit of a room deleted since announces
	// a nameless room back onto every device.
	if sql := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(sql, "EXISTS (SELECT 1 FROM group_rooms WHERE room_id = ? AND parent_group_id = ?)") {
		t.Fatalf("the edit is guarded on the room: %s", sql)
	}
	if !strings.Contains(ack, `"NOT_FOUND"`) || !strings.Contains(ack, `"no_room"`) || strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("a room gone at the commit is refused NOT_FOUND, as the lookup refuses it; got %s", ack)
	}
	if len(oh.Host.Publishes) != 0 {
		t.Fatalf("a refused edit wakes nothing; publishes %v", oh.Host.Publishes)
	}
}

func TestRoomUpdate_aRequestMadeAlreadyIsAnsweredAsItWasEvenOnceTheRoomIsGone(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, body), true, 4, `{"result":{"server_seq":4}}`),
		oh.NothingOwed,
		`[]`, // were the room looked up, it is gone
	}

	ack := oh.RunMain(t, main, body)

	// MUTATION: the record read removed, or put back behind the room lookup.
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Executes) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v executes=%v publishes=%v",
			oh.Host.TxOps, oh.Host.Executes, oh.Host.Publishes)
	}
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as done with the recorded seq, got %s", ack)
	}
}

func TestRoomUpdate_aRefusedRequestIsAnsweredItsRefusalAgain(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, body), false, 0,
			`{"result":null,"error":{"code":"NOT_FOUND","message":"no_room","details":{"reason":"no_room"}}}`),
		room, `[{"role":"OWNER"}]`, // the room is back under the id: the refusal stands
	}

	ack := oh.RunMain(t, main, body)

	// MUTATION: a refused record taken for "not made" — the edit runs now.
	if !strings.Contains(ack, `"NOT_FOUND"`) || len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a refused edit is answered its refusal and writes nothing; got %s", ack)
	}
}

func TestRoomUpdate_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	other := decoded(t, `{"room_id":"room-1","nonce":"n-1","changes":{"name":"Hall"},"base_seq":7}`)
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, other, true, 4, `{"result":{"server_seq":4}}`),
		room, `[{"role":"OWNER"}]`, oh.NothingOwed} // the rest would edit
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, body)

	// MUTATION: BeginWrite's answer not heeded — the CONFLICT said, and the
	// edit written anyway under a key another request holds.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing, got %s", ack)
	}
}

func TestRoomUpdate_anEditWithNoNonceIsRefusedBeforeAnyRead(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"

	ack := oh.RunMain(t, main, `{"room_id":"room-1","changes":{"name":"Lobby"}}`)

	// MUTATION: an empty nonce accepted — RequestKey(room, "update", "") is
	// not empty, so every nonce-less edit of the room shares one record.
	if !strings.Contains(ack, "request_key_required") || len(oh.Host.Queries) != 0 {
		t.Fatalf("an edit with no nonce is refused before any read, got %s", ack)
	}
}

func TestRoomUpdate_aRecordReadThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	// The record read fails; every read after it answers, so only failing
	// closed stops the edit.
	oh.Host.QueryResults = []string{finished, ``, room, `[{"role":"OWNER"}]`, oh.NothingOwed}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, body)

	// MUTATION: BeginWrite's answer not heeded — a failed read taken for "not
	// made", and the edit written again.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("could-not-tell is retryable and writes nothing, got %s", ack)
	}
}

func TestRoomUpdate_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	ack := edit(t, body) // no transaction answer: the commit fails

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit is refused retryably and wakes nobody, got %s", ack)
	}
}

func TestRoomUpdate_everyGateStillRefuses(t *testing.T) {
	for name, c := range map[string]struct {
		body, want string
		reads      []string
	}{
		"no admin of the parent":   {body, `"AUTH_FORBIDDEN"`, []string{finished, oh.NoRecord, room, `[]`, `[]`}},
		"no room":                  {body, `"no_room"`, []string{finished, oh.NoRecord, `[]`}},
		"a room lookup that fails": {body, `"retryable":true`, []string{finished, oh.NoRecord}},
		"no allowed field":         {`{"room_id":"room-1","nonce":"n-1","changes":{"conversation_id":"x"}}`, `"VALIDATION_FAILED"`, nil},
		"no changes":               {`{"room_id":"room-1","nonce":"n-1","changes":{}}`, `"VALIDATION_FAILED"`, nil},
		"an unfinished account":    {body, `"ok":false`, []string{`[{"user_id":"user-1","is_active":0}]`}},
	} {
		oh.ResetHost()
		oh.Host.CallerJWT = "wallet-1"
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

// A room is governed by its group, so the right to update it is the
// member's right in the GROUP — read by IsAdmin's one statement (executed on
// real rows in tests/specs/is-admin-sql.test.ts, where a member demoted in the
// group is no admin of its rooms) for the room's parent. A read answering no
// row — the demoted admin, whatever an old room row says — refuses the edit.
func TestRoomUpdate_aMemberDemotedInTheGroupCannotUpdateItsRoom(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, room, `[]`, `[]`}

	ack := oh.RunMain(t, main, body)

	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused and nothing written; got %s", ack)
	}
	// MUTATION: the room's own conversation asked of instead of its group.
	oh.HeldIsAdminRead(t, "user-1", "group-1")
}

// An edit is taken only from an admin's device that knew the
// last change of each field it sets, and records itself as that change — per
// field, so another admin's edit of another field never refuses it.
func TestRoomUpdate_isJudgedPerFieldByWhatItsDeviceKnewAndRecordsItself(t *testing.T) {
	edit(t, `{"room_id":"room-1","nonce":"n-1","changes":{"sort_order":2,"name":"Lobby"},"base_seq":7}`, oh.TxAuto)

	ops := oh.CommitWith(t, "UPDATE group_rooms SET", "INSERT INTO state_decisions")
	// MUTATION: the decision guard dropped, its fields not the edit's (in the
	// columns' order), or its home the room's own topic rather than its parent's.
	if bad := oh.DecidedBy(ops, "user-1", "conversation/group-1", "room", "room-1", []string{"name", "sort_order"}, 7); bad != "" {
		t.Fatal(bad)
	}
	// MUTATION: the room guard lost when the decision joined it — an edit of a
	// room deleted since announces it back.
	if sql := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(sql, "EXISTS (SELECT 1 FROM group_rooms WHERE room_id = ? AND parent_group_id = ?)") {
		t.Fatalf("the edit is still guarded on the room: %s", sql)
	}
}

func TestRoomUpdate_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	ack := edit(t, strings.Replace(body, `,"base_seq":7`, "", 1), oh.TxAuto)

	// MUTATION: an absent base_seq taken as 0.
	if !strings.Contains(ack, "base_seq_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an edit without base_seq is refused and writes nothing; got %s", ack)
	}
}

// The caller is still an owner or admin of the parent group as
// the commit starts — a demotion landing after the read edits nothing — refused
// by name (executed in tests/specs/room-update-sql.test.ts).
func TestRoomUpdate_b6_theCallersRoleIsInTheCommitsGuard(t *testing.T) {
	edit(t, body, oh.TxAuto)

	ops := oh.CommitWith(t, "UPDATE group_rooms SET")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the role left out of the guard — the read is the only gate.
	if !strings.Contains(oh.GuardOf(ops), "gr.role IN ('OWNER', 'ADMIN')") || !strings.Contains(record, oh.ReasonNotAnAdmin) {
		t.Fatalf("the guard asks the caller's role and names its miss: %s", record)
	}
	if args := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(args, " user-1 group-1 group-1 ") {
		t.Fatalf("the role asked is the caller's, in the parent group; got %s", args)
	}
}

// Who may post in the room is one of the columns an edit writes, as the 0 or 1
// it was checked to be — never a JSON boolean, never a string.
func TestRoomUpdate_writesWhoMayPostAsZeroOrOne(t *testing.T) {
	edit(t, `{"room_id":"room-1","nonce":"n-1","changes":{"posting_admins_only":true},"base_seq":7}`, oh.TxAuto)

	ops := oh.CommitWith(t, "UPDATE group_rooms SET")
	update := ops[indexOf(ops, "UPDATE group_rooms SET")]
	// MUTATION: the column left out of `columns` — the switch writes nothing.
	if !strings.Contains(update.SQL, "posting_admins_only = CASE WHEN ? THEN ? ELSE posting_admins_only END") {
		t.Fatalf("the edit writes who may post: %s", update.SQL)
	}
	i := 0
	for j, c := range columns {
		if c == "posting_admins_only" {
			i = j * 2
		}
	}
	if update.Args[i] != float64(1) || update.Args[i+1] != float64(1) {
		t.Fatalf("written as 1; got %v %v", update.Args[i], update.Args[i+1])
	}
	for _, bad := range []string{`"1"`, `2`, `"true"`} {
		ack := edit(t, `{"room_id":"room-1","nonce":"n-1","changes":{"posting_admins_only":`+bad+`},"base_seq":7}`, oh.TxAuto)
		if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s is no flag; got %s", bad, ack)
		}
	}
}

// A refused edit was written to the device's own row before the server saw
// it, and is never sent again: the refusal carries the room back as the server
// holds it.
func TestRoomUpdate_aRefusalBeforeTheCommitCarriesTheRoomBack(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, room, `[]`,
		`[{"data":"{\"room_id\":\"room-1\",\"posting_admins_only\":0,\"server_seq\":12}","server_seq":12}]`}

	ack := oh.RunMain(t, main, `{"room_id":"room-1","nonce":"n-1","changes":{"posting_admins_only":true},"base_seq":7}`)

	// MUTATION: a plain refusal — the phone keeps the value it wrote for good.
	for _, want := range []string{`"AUTH_FORBIDDEN"`, `"reason":"not_an_admin"`, `"topic":"conversation/group-1"`,
		`"server_seq":12`, `"restore":{"data":{"room_id":"room-1","posting_admins_only":0,"server_seq":12},"type":"room.updated"}`} {
		if !strings.Contains(ack, want) {
			t.Fatalf("want %s in %s", want, ack)
		}
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing written; got %v", oh.Host.TxOps)
	}
}

func TestRoomUpdate_theCommitsRefusalsCarryTheRoomBack(t *testing.T) {
	edit(t, body, oh.TxAuto)

	ops := oh.CommitWith(t, "UPDATE group_rooms SET")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: AdminRefusal / RefusalOr without the restore — a demoted
	// admin's or a stale edit's value stays on that phone.
	if !strings.Contains(record, "json_object('type', 'room.updated'") {
		t.Fatalf("the role's refusal carries the room: %s", record)
	}
	if args := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(args, " room.updated ") {
		t.Fatalf("the stale refusal carries the room; args %s", args)
	}
}

// A room's fields are typed and bounded before anything is read.
func TestRoomUpdate_b9_aFieldPastItsBoundIsRefusedBeforeAnyRead(t *testing.T) {
	for name, changes := range map[string]string{
		"a long name":         `{"name":"` + strings.Repeat("x", oh.GroupNameMaxRunes+1) + `"}`,
		"a long description":  `{"description":"` + strings.Repeat("x", oh.GroupDescriptionMaxRunes+1) + `"}`,
		"a long emoji":        `{"emoji":"` + strings.Repeat("x", oh.RoomEmojiMaxBytes+1) + `"}`,
		"a sort order string": `{"sort_order":"1"}`,
		"a sort order far":    `{"sort_order":1e12}`,
	} {
		ack := edit(t, `{"room_id":"room-1","nonce":"n-1","base_seq":7,"changes":`+changes+`}`, oh.TxAuto)
		// MUTATION: no bound — one edit rides every member's feed at any size.
		if !strings.Contains(ack, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused, nothing written; got %s", name, ack)
		}
	}
}
