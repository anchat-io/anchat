//go:build !wasip1

// conversation.delete runs once, however often the outbox sends it: one commit holds the delete — every
// member left, their privacy exceptions ended, a group's rooms with
// it — its event, every member's copy and its record. Only those it belongs to
// may delete it: a group's owner. (A DM has no server
// row: its delete is `dm.close`, a deposit.)
//
// RULE FOR THIS FILE: every assertion traces to that contract. The cascade is
// EXECUTED in tests/specs/conversation-delete-sql.test.ts.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const deleteBody = `{"conversation_id":"conv-1","user_id":"user-1","deleted_at":"2026-09-16T10:00:00.000Z","nonce":"conv-1:delete"}`

const caller = `[{"user_id":"user-1","is_active":1}]`

const ownGroup = `[{"conversation_type":"GROUP","created_by":"user-1"}]`

// members: everyone in the conversation before the delete (GroupAudienceFor).
const members = `[{"user_id":"user-1"},{"user_id":"user-2"}]`

func run(t *testing.T, tx string, body string, reads ...string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = reads
	if tx != "" {
		oh.Host.TxResults = []string{tx}
	}
	return oh.RunMain(t, main, body)
}

func deletingGroup(t *testing.T, tx string) string {
	return run(t, tx, deleteBody, caller, oh.NoRecord, ownGroup, members, oh.NothingOwed)
}

func recorded(t *testing.T, body string) string {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	return oh.RecordedRow(t, deleteRequest{ConversationID: r.ConversationID, UserID: r.UserID, Nonce: r.Nonce}, true, 4,
		`{"result":{"conversation_id":"conv-1","deleted_at":"2026-09-16T10:00:00.000Z","server_seq":4}}`)
}

func TestDelete_isOneCommitOfDeleteEventCopiesAndRecord(t *testing.T) {
	ack := deletingGroup(t, oh.TxAuto)

	// MUTATION: the copies delivered in a commit of their own — a run that
	// stops between leaves the removed members never told, owed by nothing.
	ops := oh.CommitWith(t, "SET status = 'DELETED'", "SET left_at = ?, server_seq", "INSERT INTO events",
		"INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	oh.AssertRowSeqStamped(t, ops, "SET left_at = ?, server_seq", "conversation/conv-1")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("conversation.delete", "user-1", "conv-1:delete")) {
		t.Fatalf("the record is the caller's own key, the nonce; got %s", got)
	}
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":9`) ||
		!strings.Contains(ack, `"deleted_at":"2026-09-16T10:00:00.000Z"`) || !strings.Contains(ack, `"conversation_id":"conv-1"`) {
		t.Fatalf("the delete is answered as the client reads it, at its recorded seq; got %s", ack)
	}
	// The home wake is a fanout_owed row of its own: the copies are told apart
	// by their topics, so a commit holding only the home wake does not pass.
	if got := oh.ArgsOf(ops, "INSERT INTO fanout_owed"); !strings.Contains(got, "user/user-2/feed") {
		t.Fatalf("the members' copies are owed in the commit; got %s", got)
	}
	if !oh.HomeWakeOwed(ops, "conversation/conv-1") {
		t.Fatalf("the commit owes the conversation its wake; ops %v", ops)
	}
}

func TestDelete_everyMemberBeforeTheDeleteIsOwedItsCopy(t *testing.T) {
	deletingGroup(t, oh.TxAuto)

	ops := oh.CommitWith(t, "INSERT INTO fanout_owed")
	got := oh.ArgsOf(ops, "INSERT INTO fanout_owed")
	// MUTATION: the audience selected in the commit (ParticipantFeeds) — the
	// commit takes every member out, so nobody is told.
	if !strings.Contains(got, "user/user-1/feed") || !strings.Contains(got, "user/user-2/feed") ||
		!strings.Contains(got, "conversation.deleted") {
		t.Fatalf("every member read before the commit is owed the delete; got %s", got)
	}
}

func TestDelete_anOwnerDeletingAGroupEndsItsRoomsInTheSameCommit(t *testing.T) {
	deletingGroup(t, oh.TxAuto)

	// MUTATION: the cascade flag false for a group — its rooms live on, their
	// members still receiving them.
	ops := oh.CommitWith(t, "SET status = 'DELETED'", "DELETE FROM group_rooms WHERE parent_group_id = ?",
		"DELETE FROM conversation_privacy_exceptions WHERE conversation_id IN")
	if got := oh.ArgsOf(ops, "DELETE FROM conversation_privacy_exceptions WHERE conversation_id IN"); !strings.HasPrefix(got, "[[conv-1 ") || strings.Count(got, " ") != 1 {
		t.Fatalf("the rooms' exceptions go with the group's; got %s", got)
	}
}

func TestDelete_aRequestMadeAlreadyIsAnsweredAsItWasAndWritesNothing(t *testing.T) {
	// Before the conversation is read: it is gone, and NOT_FOUND would answer.
	ack := run(t, "", deleteBody, caller, recorded(t, deleteBody), oh.NothingOwed, `[]`)

	// MUTATION: BeginWrite below the conversation read — a delete that landed
	// is answered NOT_FOUND.
	if !strings.Contains(ack, `"deduped":true`) || !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("a replay is answered as it first was; got %s", ack)
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestDelete_anotherDevicesDeleteIsTheSameRequest(t *testing.T) {
	// The same account deletes the same conversation from another device: the
	// key is the account's for that conversation, the instant its own.
	other := strings.Replace(deleteBody, "2026-09-16T10:00:00.000Z", "2026-09-16T10:05:00.000Z", 1)
	ack := run(t, "", other, caller, recorded(t, deleteBody), oh.NothingOwed)

	// MUTATION: the digest of the whole request — deleted_at in it — and the
	// second device's delete is refused request_key_reused for good.
	if !strings.Contains(ack, `"deduped":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("answered as the delete made, writing nothing; got %s", ack)
	}
}

func TestDelete_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	other := strings.Replace(deleteBody, `"conversation_id":"conv-1"`, `"conversation_id":"conv-2"`, 1)
	ack := run(t, "", other, caller, recorded(t, deleteBody))

	// MUTATION: the digest without the conversation — a delete of another
	// conversation under a reused nonce is answered as done, and never made.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused and writes nothing; got %s", ack)
	}
}

func TestDelete_aRecordThatCouldNotBeReadIsRetryableAndWritesNothing(t *testing.T) {
	ack := run(t, "", deleteBody, caller)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("could-not-tell is retryable and writes nothing; got %s", ack)
	}
}

func TestDelete_aRequestWithNoNonceIsRefused(t *testing.T) {
	ack := run(t, oh.TxAuto, `{"conversation_id":"conv-1","user_id":"user-1","deleted_at":"t"}`, caller, oh.NoRecord, ownGroup, members)

	// MUTATION: a key defaulted from the body — the request is no longer the
	// client's to name.
	if !strings.Contains(ack, "request_key_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a delete with no nonce is refused; got %s", ack)
	}
}

func TestDelete_aFailedCommitIsRetryableAndWakesNobody(t *testing.T) {
	ack := deletingGroup(t, "")

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed delete is retryable and announces nothing; got %s", ack)
	}
}

func TestDelete_everyGateStillRefuses(t *testing.T) {
	head := []string{caller, oh.NoRecord}
	for name, c := range map[string]struct {
		body  string
		reads []string
		want  string
	}{
		// MUTATION: user_id unchecked — a delete in another's name.
		"another's name":  {strings.Replace(deleteBody, `"user_id":"user-1"`, `"user_id":"user-2"`, 1), head, `"AUTH_FORBIDDEN"`},
		"no conversation": {deleteBody, append(head, `[]`), `"NOT_FOUND"`},
		// MUTATION: a failed read taken for "no conversation" (as it was).
		"conversation unread": {deleteBody, append(head, ``), `"STORAGE_ERROR"`},
		// MUTATION: the owner check removed — any member erases the group
		// from every device.
		"not the owner": {deleteBody, append(head, `[{"conversation_type":"GROUP","created_by":"user-2"}]`), `"AUTH_FORBIDDEN"`},
		// MUTATION: the type check removed — a room "deleted" by a member.
		"a room": {deleteBody, append(head, `[{"conversation_type":"CHANNEL","created_by":"user-1"}]`), `"VALIDATION_FAILED"`},
		// MUTATION: a branch for another kind of conversation brought back (the
		// DM's, gone) — anything but a group is refused by name.
		"not a group": {deleteBody, append(head, `[{"conversation_type":"OTHER","created_by":"user-1"}]`), `"VALIDATION_FAILED"`},
		// MUTATION: a failed audience read taken for "nobody to tell".
		"members unread": {deleteBody, append(head, ownGroup, ``), `"STORAGE_ERROR"`},
	} {
		ack := run(t, oh.TxAuto, c.body, c.reads...)
		if !strings.Contains(ack, c.want) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused %s and nothing written; got %s tx=%v", name, c.want, ack, oh.Host.TxOps)
		}
	}
}

// A deleted group's public avatar is released: the delete owes, in
// its own commit, the job a replaced avatar owes (conversation-update), naming
// the group as the owner and no file.
func TestDelete_aGroupOwesTheReleaseOfItsAvatarInTheSameCommit(t *testing.T) {
	deletingGroup(t, oh.TxAuto)

	ops := oh.CommitWith(t, "SET status = 'DELETED'", "INSERT INTO fanout_owed", "INSERT INTO idempotency_log")
	var jobs []oh.TxOp
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") && strings.Contains(fmt.Sprint(op.Args), "storage.unpin-superseded") {
			jobs = append(jobs, op)
		}
	}
	// MUTATION: the release not owed — the avatar of a deleted group stays
	// pinned and fetchable for good.
	if len(jobs) != 1 {
		t.Fatalf("one release job in the delete's commit; got %d", len(jobs))
	}
	args := fmt.Sprint(jobs[0].Args)
	if !strings.Contains(args, `{"owner":"conversation:conv-1"}`) || strings.Contains(args, "Qm") {
		t.Fatalf("the job names the group, never a file; got %s", args)
	}
	// MUTATION: the job not held to the delete's record — a refused delete
	// (not the owner any more) owes the release of a group still shown.
	if !strings.Contains(jobs[0].SQL, "idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatalf("owed only where the delete applied; got %s", jobs[0].SQL)
	}
}

// A group's join requester hears only that
// its request is over, on its own feed — never the group's delete. Executed in
// tests/specs/conversation-delete-sql.
func TestDelete_bug1218_aRequestEndsOnItsRequestersFeedAlone(t *testing.T) {
	run(t, oh.TxAuto, deleteBody, caller, oh.NoRecord, ownGroup, members, oh.NothingOwed)
	ops := oh.CommitWith(t, "INSERT INTO idempotency_log", "'request-end/'")
	got := oh.ArgsOf(ops, "'request-end/' || p.conversation_id")
	// MUTATION: the request ends not owed by a group's delete.
	if !strings.Contains(got, "participant.removed-self") || !strings.Contains(got, "conv-1") {
		t.Fatalf("a group's delete owes each closed request its end; got %s", got)
	}
	// The audience read is the one that leaves requests out.
	read := false
	for _, q := range oh.Host.Queries {
		read = read || q.Query == oh.GroupAudienceSQL()
	}
	if !read {
		t.Fatalf("the delete reads its audience without the requests; reads %v", oh.Host.Queries)
	}
}
