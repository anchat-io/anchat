//go:build !wasip1

// Only an accepted, current member edits, and an edit is bounded as a send is. The guard's statements
// are executed in tests/specs/message-edit-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestEdit_whenItCommits_thenItsGuardJudgesTheAuthorAMember(t *testing.T) {
	edits()

	oh.RunMain(t, main, edit)

	ops := oh.CommitWith(t, "UPDATE messages")
	// MUTATION: the guard back to "not deleted" alone — a removed member
	// rewrites what the others read.
	guard := oh.GuardOf(ops)
	if want := oh.MemberStands("c-1", "user-1"); !strings.Contains(guard, want.SQL) || !oh.HoldsCond(ops, want) {
		t.Fatalf("the guard must judge the author an accepted member; got %s", guard)
	}
	// MUTATION: a person's block read back (gone with the server's DMs).
	if strings.Contains(guard, "user_blocks") {
		t.Fatalf("no person's block is judged; got %s", guard)
	}
	if !strings.Contains(guard, notDeleted) {
		t.Fatalf("a deleted message stays refused; got %s", guard)
	}
}

func TestEdit_whenTheCiphertextIsOverTheCeiling_thenRefusedBeforeAnything(t *testing.T) {
	edits()

	big := strings.Repeat("A", oh.MessageCiphertextMaxBytes+1)
	out := oh.RunMain(t, main, strings.Replace(edit, `"encrypted_content":"AAAA"`, `"encrypted_content":"`+big+`"`, 1))

	// MUTATION: no ceiling — an edit stores and fans out any size.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, "too large") {
		t.Fatalf("an edit over the send's ceiling is refused; got %s", out)
	}
	wroteNothing(t)
}

func TestEdit_whenEditedAtIsNotTheClientsStamp_thenRefusedBeforeAnything(t *testing.T) {
	for _, at := range []string{"9999-12-31T23:59:59.000Z", "yesterday", "2026-09-24T12:00:00Z"} {
		edits()

		out := oh.RunMain(t, main, strings.Replace(edit, "2026-09-24T12:00:00.000Z", at, 1))

		// MUTATION: `edited_at` stored as given — every member is shown a time
		// the author made up.
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, "edited_at") {
			t.Fatalf("%s: refused; got %s", at, out)
		}
		wroteNothing(t)
	}
}

func TestEdit_whenADescriptorNamesItsFile_thenRefusedBeforeAnything(t *testing.T) {
	edits()

	out := oh.RunMain(t, main, strings.Replace(edit, `"base_seq":7`,
		`"base_seq":7,"metadata":"{\"attachments\":[{\"attachment_id\":\"a-1\",\"file_name\":\"x.pdf\"}]}"`, 1))

	// MUTATION: the name check dropped — an edit stores the name in plaintext.
	if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, "sealed body") {
		t.Fatalf("a file name in the plaintext metadata must be refused; got %s", out)
	}
	wroteNothing(t)
}

// An edit is new text: in a read-only room a member's edit of their own
// message is refused by the room's own code, with its reason, and nothing is
// written.
func TestEdit_whenTheRoomIsReadOnlyForTheAuthor_thenRefusedByItsOwnCode(t *testing.T) {
	edits()
	oh.Host.QueryResults[2] = `[{"sender_id":"user-1","read_only":1}]`

	out := oh.RunMain(t, main, edit)

	// MUTATION: the read's answer not acted on — the edit reaches its commit.
	if !strings.Contains(out, `"code":"ROOM_READ_ONLY"`) || !strings.Contains(out, `"reason":"posting_admins_only"`) {
		t.Fatalf("a member's edit in a read-only room is refused by its own code; got %s", out)
	}
	if strings.Contains(out, "AUTH_FORBIDDEN") {
		t.Fatalf("a read-only refusal is no membership refusal; got %s", out)
	}
	wroteNothing(t)
}

// A removed device of a member of a read-only room is told it was removed.
func TestEdit_whenARemovedDeviceEditsInAReadOnlyRoom_thenRefusedAsRevoked(t *testing.T) {
	script(oh.NoRecord, removedDevice)
	oh.Host.QueryResults[2] = `[{"sender_id":"user-1","read_only":1}]`

	out := oh.RunMain(t, main, edit)

	// MUTATION: the read-only answer before the device's standing.
	if !strings.Contains(out, `"DEVICE_REVOKED"`) || strings.Contains(out, "ROOM_READ_ONLY") {
		t.Fatalf("a removed device is told so first; got %s", out)
	}
	wroteNothing(t)
}

func TestEdit_whenItsReadAsksReadOnly_thenOnlyForAMember(t *testing.T) {
	edits()

	oh.RunMain(t, main, edit)

	read := oh.Host.Queries[2]
	// MUTATION: the membership left out of the read — a removed member is told
	// "read only" where the commit would name them not a participant.
	if !strings.Contains(read.Query, oh.MemberStands("c-1", "user-1").SQL) ||
		!strings.Contains(read.Query, oh.MayPostStands("c-1", "user-1").SQL) {
		t.Fatalf("read-only is asked of a member only; got %s", read.Query)
	}
}

func TestEdit_whenItCommits_thenItsGuardJudgesTheRoomsPostingRule(t *testing.T) {
	edits()

	oh.RunMain(t, main, edit)

	ops := oh.CommitWith(t, "UPDATE messages")
	// MUTATION: the guard without MayPostStands — a room switched to read-only
	// since the read lets a member rewrite an announcement.
	guard := oh.GuardOf(ops)
	if want := oh.MayPostStands("c-1", "user-1"); !strings.Contains(guard, want.SQL) || !oh.HoldsCond(ops, want) {
		t.Fatalf("the guard must judge the room's posting rule; got %s", guard)
	}
}
