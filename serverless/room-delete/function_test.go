//go:build !wasip1

// Deleting a room ends every privacy exception still held on it, in
// the same commit that marks its participants left.
//
// room.delete runs once, however often the
// outbox sends it. The deletion — row, tombstone, members leaving, exceptions,
// the parent topic's event — the copy every member's feed is owed and its
// record are one commit of a size that does not grow with the group; a replay,
// found before the room lookup the deletion makes fail, is answered as it was
// rather than NOT_FOUND.
//
// RULE FOR THIS FILE: every assertion traces to those contracts. The guard and
// the audience the commit selects are executed in
// tests/specs/room-delete-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const body = `{"room_id":"room-1","deleted_at":"2026-09-16T10:00:00.000Z"}`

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

// deletion runs the request past every gate — the caller, no record, the room,
// an admin of its group — its commit answered `tx` (none: it fails), nothing
// left owed after it.
func deletion(t *testing.T, tx ...string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord, room, `[{"role":"OWNER"}]`, oh.NothingOwed}
	oh.Host.TxResults = tx
	return oh.RunMain(t, main, body)
}

func TestRoomDelete_isOneCommitAnsweredAtItsRecordedSeq(t *testing.T) {
	ack := deletion(t, oh.TxAuto)

	// MUTATION: any step, the event, the copies or the record outside the
	// commit — a failure between them leaves a room half-deleted, or deleted
	// and untold.
	ops := oh.CommitWith(t, "DELETE FROM group_rooms", "UPDATE conversations SET status = 'DELETED'",
		"UPDATE conversation_participants SET left_at", "DELETE FROM conversation_privacy_exceptions",
		"INSERT INTO events", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	// MUTATION: the key not scoped to the caller.
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("room.delete", "user-1", oh.RequestKey("room-1", "delete"))) {
		t.Fatalf("the record is this caller's deletion of this room, got %s", got)
	}
	// MUTATION: the digest taken of a part of the request.
	digest, _ := oh.RequestDigest(decoded(t, body))
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, digest) {
		t.Fatalf("the record holds the digest of the request as decoded; got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) {
		t.Fatalf("answered at the seq its record holds, got %s", ack)
	}
	if !oh.HomeWakeOwed(ops, "conversation/group-1") ||
		!strings.Contains(oh.ArgsOf(ops, "SELECT ?, ?, ?, 'wake'"), oh.HomePart+" conversation/group-1 room.deleted ") {
		t.Fatalf("the commit owes the parent topic its room.deleted wake; ops were %v", ops)
	}
}

func TestRoomDelete_endsTheRoomsExceptionsWithItsParticipants(t *testing.T) {
	deletion(t, oh.TxAuto)

	// MUTATION: the exceptions left standing on a room nobody is in any more.
	ops := oh.CommitWith(t, "UPDATE conversation_participants SET left_at", "DELETE FROM conversation_privacy_exceptions")
	if got := oh.ArgsOf(ops, "DELETE FROM conversation_privacy_exceptions"); !strings.Contains(got, "room-conv") {
		t.Fatalf("the room's own exceptions end, got %s", got)
	}
	if got := oh.ArgsOf(ops, "SET ghost_trail_exempt = 0"); !strings.Contains(got, "room-conv") {
		t.Fatalf("its members' ghost-trail exemption ends there too, got %s", got)
	}
}

// A statement per member's feed made a group of ~90 a commit over the host's
// 100 statements, refused every time: such a room could never be deleted.
func TestRoomDelete_theFeedsAreOneStatementTheCommitSelects(t *testing.T) {
	deletion(t, oh.TxAuto)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed")
	// MUTATION: the members read before the commit and named one by one.
	owed := 0
	for _, op := range ops {
		// The parent's own wake is no feed copy (oh.HomeWakeOwed).
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && !strings.Contains(op.SQL, "SELECT ?, ?, ?, 'wake'") {
			owed++
			if !strings.Contains(op.SQL, "FROM conversation_participants") || !strings.Contains(oh.ArgsOf([]oh.TxOp{op}, "fanout_owed"), "group-1") {
				t.Fatalf("the parent's members are selected in the commit: %s", op.SQL)
			}
		}
	}
	if owed != 1 || len(oh.Host.Queries) != 5 {
		t.Fatalf("one owed statement and no member read before it; owed %d, queries %v", owed, oh.Host.Queries)
	}
}

func TestRoomDelete_appliesOnlyWhileTheRoomIsThere(t *testing.T) {
	ack := deletion(t, oh.TxAutoRefused)

	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	// MUTATION: the guard dropped — a second admin's deletion of a room gone
	// announces it gone again, at a new seq.
	if sql := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(sql, "EXISTS (SELECT 1 FROM group_rooms WHERE room_id = ?") {
		t.Fatalf("the deletion is guarded on the room: %s", sql)
	}
	for _, f := range []string{"DELETE FROM group_rooms", "UPDATE conversations SET status", "SET left_at",
		"DELETE FROM conversation_privacy_exceptions", "SET ghost_trail_exempt = 0", "INSERT INTO events", "INSERT INTO fanout_owed"} {
		if sql := oh.SQLOf(ops, f); !strings.Contains(sql, "FROM idempotency_log WHERE key = ? AND applied = 1") {
			t.Fatalf("%s is written only where the deletion applies: %s", f, sql)
		}
	}
	// MUTATION: the refusal answered NOT_FOUND — the deletion, made by another
	// admin, reads to this device as a failure.
	if !strings.Contains(ack, `"ok":true`) || strings.Contains(ack, `"server_seq"`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a room deleted another way is done, announcing nothing; got %s publishes %v", ack, oh.Host.Publishes)
	}
}

func TestRoomDelete_aRequestMadeAlreadyIsAnsweredAsItWasOnceTheRoomIsGone(t *testing.T) {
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

func TestRoomDelete_aReplayDeliversWhatItStillOwesUnderItsOwnRecord(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, body), true, 4, `{"result":{"server_seq":4}}`),
		`{"rows":[{"part":"","topic":"user/user-2/feed","kind":"wake","event_type":"room.deleted","data":"","ids":"{}"}]}`,
	}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, body)

	// MUTATION: the copies filed under a key a conversation's copies could hold.
	if !strings.Contains(oh.Host.Queries[2].Args, oh.RecordKey("room.delete", "user-1", oh.RequestKey("room-1", "delete"))) {
		t.Fatalf("what it owes is read under its own record's key; got %v", oh.Host.Queries[2])
	}
	// MUTATION: the replay answered without delivering — the copy lost for good.
	oh.CommitWith(t, "DELETE FROM fanout_owed")
	if !strings.Contains(ack, `"deduped":true`) {
		t.Fatalf("then answered as done; got %s", ack)
	}
}

func TestRoomDelete_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	other := decoded(t, body)
	other.DeletedAt = "2026-09-17T10:00:00.000Z"
	oh.Host.QueryResults = []string{finished, oh.RecordedRow(t, other, true, 4, `{"result":{"server_seq":4}}`),
		room, `[{"role":"OWNER"}]`, oh.NothingOwed} // the rest would delete
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, body)

	// MUTATION: BeginWrite's answer not heeded — the CONFLICT said, and the
	// deletion committed anyway under a key another request holds.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing, got %s", ack)
	}
}

func TestRoomDelete_aRecordReadThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	// The record read fails; every read after it answers, so only failing
	// closed stops the deletion.
	oh.Host.QueryResults = []string{finished, ``, room, `[{"role":"OWNER"}]`, oh.NothingOwed}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, body)

	// MUTATION: BeginWrite's answer not heeded — a failed read taken for "not
	// made", and the deletion committed again.
	if len(oh.Host.TxOps) != 0 || !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("could-not-tell is retryable and writes nothing, got %s", ack)
	}
}

func TestRoomDelete_aFailedCommitIsRetryableAndAnnouncesNothing(t *testing.T) {
	ack := deletion(t) // no transaction answer: the commit fails

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit is refused retryably and wakes nobody, got %s", ack)
	}
}

func TestRoomDelete_everyGateStillRefuses(t *testing.T) {
	for name, c := range map[string]struct {
		body, want string
		reads      []string
	}{
		"no admin of the parent":   {body, `"AUTH_FORBIDDEN"`, []string{finished, oh.NoRecord, room, `[]`}},
		"no room":                  {body, `"NOT_FOUND"`, []string{finished, oh.NoRecord, `[]`}},
		"a room lookup that fails": {body, `"retryable":true`, []string{finished, oh.NoRecord}},
		"no time":                  {`{"room_id":"room-1"}`, `"VALIDATION_FAILED"`, nil},
		"no room id":               {`{"deleted_at":"2026-09-16T10:00:00.000Z"}`, `"VALIDATION_FAILED"`, nil},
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

// The caller is still an owner or admin of the parent group as
// the commit starts — a demotion landing after the read deletes nothing —
// refused by name (executed in tests/specs/room-delete-sql.test.ts).
func TestRoomDelete_b6_theCallersRoleIsInTheCommitsGuard(t *testing.T) {
	deletion(t, oh.TxAuto)

	ops := oh.CommitWith(t, "DELETE FROM group_rooms")
	record := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: the role left out of the guard — the read is the only gate.
	if !strings.Contains(oh.GuardOf(ops), "gr.role IN ('OWNER', 'ADMIN')") || !strings.Contains(record, oh.ReasonNotAnAdmin) {
		t.Fatalf("the guard asks the caller's role and names its miss: %s", record)
	}
}
