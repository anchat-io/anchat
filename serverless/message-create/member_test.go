//go:build !wasip1

// Only an accepted, current member writes into a conversation,
// and a client says only what a client may. The guard's statements
// are executed in tests/specs/message-create-sql.test.ts; these hold that the
// send reads and commits them.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// participantRead is the pre-commit batch's membership read of the sender.
func participantRead(t *testing.T) string {
	t.Helper()
	if len(oh.Host.TxOps) == 0 {
		t.Fatal("no pre-commit batch")
	}
	var batch struct {
		Ops []oh.TxOp `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	for _, op := range batch.Ops {
		if strings.Contains(op.SQL, "SELECT 1 AS c FROM conversation_participants") {
			return op.SQL
		}
	}
	t.Fatal("no membership read in the batch")
	return ""
}

func TestCreate_whenTheSenderHoldsAPendingRow_thenTheReadDoesNotCountItAMember(t *testing.T) {
	sends()

	oh.RunMain(t, main, send)

	// MUTATION: the read back to `left_at IS NULL` alone — a join requester's
	// PENDING row passes, and their message is stored and pushed to the group.
	if read := participantRead(t); !strings.Contains(read, oh.AcceptedMemberSQL) {
		t.Fatalf("the membership read must ask for an accepted row; got %s", read)
	}
}

func TestCreate_whenTheSendCommits_thenItsGuardJudgesTheSenderAMember(t *testing.T) {
	sends()

	oh.RunMain(t, main, send)

	ops := oh.CommitWith(t, "INSERT INTO messages")
	// MUTATION: the guard dropped — a member removed between the read and the
	// commit is let through.
	guard := oh.GuardOf(ops)
	if want := oh.MemberStands("c-1", "user-1"); !strings.Contains(guard, want.SQL) || !oh.HoldsCond(ops, want) {
		t.Fatalf("the guard must judge the sender an accepted member; got %s", guard)
	}
}

func TestCreate_whenTheContentTypeIsSystem_thenRefusedBeforeAnything(t *testing.T) {
	for _, kind := range []string{"SYSTEM", "EMOJI", "anything"} {
		sends()

		out := oh.RunMain(t, main, strings.Replace(send, `"encryption_version":4`,
			`"encryption_version":4,"content_type":"`+kind+`"`, 1))

		// MUTATION: any content type stored — a client SYSTEM message is drawn as
		// the server's own notice and pushed as a pin.
		if !strings.Contains(out, `"VALIDATION_FAILED"`) {
			t.Fatalf("%s: a client may not send it; got %s", kind, out)
		}
		storedNothing(t)
	}
}

func TestCreate_whenADescriptorNamesItsFile_thenRefusedBeforeAnything(t *testing.T) {
	sends()

	out := oh.RunMain(t, main, withAttachments(`[{\"attachment_id\":\"att-1\",\"file_name\":\"passport.pdf\"}]`))

	// MUTATION: the name check dropped — the file's name is stored in plaintext.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, "sealed body") {
		t.Fatalf("a file name in the plaintext metadata must be refused; got %s", out)
	}
	storedNothing(t)
}

// A read-only room: a member who is no owner or admin of its group is refused
// ROOM_READ_ONLY, with its reason in the details, and nothing is stored.
func TestCreate_whenTheRoomIsReadOnlyForTheSender_thenRefusedByItsOwnCode(t *testing.T) {
	mayNotPost = `[{"c":1}]`
	standing()
	oh.Host.QueryResults = []string{oh.NoRecord}

	out := oh.RunMain(t, main, send)

	// MUTATION: the pre-commit read not acted on — the send reaches its commit.
	// MUTATION: AckError in place of the reasoned answer — no reason in details.
	if !strings.Contains(out, `"code":"ROOM_READ_ONLY"`) || !strings.Contains(out, `"reason":"posting_admins_only"`) ||
		!strings.Contains(out, `"retryable":false`) {
		t.Fatalf("a member in a read-only room is refused by its own code; got %s", out)
	}
	// Never the code that makes a phone leave the room.
	if strings.Contains(out, "AUTH_FORBIDDEN") || strings.Contains(out, "not a participant") {
		t.Fatalf("a read-only refusal is no membership refusal; got %s", out)
	}
	storedNothing(t)
}

// A caller who is no member of a read-only room is told that, by its own name.
func TestCreate_whenANonMemberSendsIntoAReadOnlyRoom_thenRefusedAsANonMember(t *testing.T) {
	mayNotPost = `[{"c":1}]`
	batchWith(`[]`, `[{"device_id":"ios-b","lapsed":0}]`, `[]`)
	oh.Host.QueryResults = []string{oh.NoRecord}

	out := oh.RunMain(t, main, send)

	// MUTATION: the posting check before the membership check.
	if !strings.Contains(out, `"AUTH_FORBIDDEN"`) || !strings.Contains(out, "not a participant") {
		t.Fatalf("the membership refusal comes first; got %s", out)
	}
	storedNothing(t)
}

// A removed device of a member of a read-only room is told it was removed: the
// final fact about the sender's phone, which the phone acts on.
func TestCreate_whenARemovedDeviceSendsIntoAReadOnlyRoom_thenRefusedAsRevoked(t *testing.T) {
	mayNotPost = `[{"c":1}]`
	removed()
	oh.Host.QueryResults = []string{oh.NoRecord}

	out := oh.RunMain(t, main, send)

	// MUTATION: the read-only answer before the device's standing.
	if !strings.Contains(out, `"DEVICE_REVOKED"`) || strings.Contains(out, "ROOM_READ_ONLY") {
		t.Fatalf("a removed device is told so first; got %s", out)
	}
	storedNothing(t)
}

func TestCreate_whenThePostingReadFailed_thenSaidAndRetriedNeverOpen(t *testing.T) {
	standing()
	oh.Host.BatchResults = []string{strings.Replace(oh.Host.BatchResults[0],
		`{"rows":[]}]}`, `{"rows":[],"error":"read failed"}]}`, 1)}
	oh.Host.QueryResults = []string{oh.NoRecord}

	out := oh.RunMain(t, main, send)

	// MUTATION: the error check dropped — a failed read lets a member post.
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) ||
		!strings.Contains(out, "post in this room") {
		t.Fatalf("a failed posting read is said, and retried; got %s", out)
	}
	storedNothing(t)
}

func TestCreate_whenTheSendCommits_thenItsGuardJudgesTheRoomsPostingRule(t *testing.T) {
	sends()

	oh.RunMain(t, main, send)

	ops := oh.CommitWith(t, "INSERT INTO messages")
	// MUTATION: the guard without MayPostStands — a room switched to read-only,
	// or a sender demoted, between the read and the commit is let through.
	guard := oh.GuardOf(ops)
	if want := oh.MayPostStands("c-1", "user-1"); !strings.Contains(guard, want.SQL) || !oh.HoldsCond(ops, want) {
		t.Fatalf("the guard must judge the room's posting rule; got %s", guard)
	}
	if record := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(record, "'ROOM_READ_ONLY'") {
		t.Fatalf("the commit's refusal names the posting rule; got %s", record)
	}
}
