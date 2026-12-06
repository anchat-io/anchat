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
