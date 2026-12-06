//go:build !wasip1

// An ack deletes the window the device took but what it holds, and what it
// releases — never what has not come.
package main

import (
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var mbox = strings.Repeat("b", 32)

func ownMailbox(nextSeq string) {
	oh.CallerOfSessionDevice()
	oh.SetTestMailboxRefundKey()
	oh.Host.QueryResults = append(oh.Host.QueryResults,
		`{"rows":[{"mailbox_id":"`+mbox+`"}]}`, `{"rows":[{"next_seq":`+nextSeq+`}]}`)
}

// toDelete scripts the deposits the ack reads before its delete: each seq with
// its deposit id and the refund its door's tag gave it ("" for none).
func toDelete(rows ...[3]string) {
	parts := make([]string, len(rows))
	for i, r := range rows {
		refund := "null"
		if r[2] != "" {
			refund = `"` + oh.DepositRefund(oh.TestMailboxRefundKey(), mbox, r[1], oh.DoorStoredTag(oh.TestMailboxRefundKey(), r[2])) + `"`
		}
		parts[i] = `{"mailbox_id":"` + mbox + `","seq":` + r[0] + `,"deposit_id":"` + r[1] + `","refund":` + refund + `}`
	}
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[`+strings.Join(parts, ",")+`]}`)
}

func TestAck_deletesTheWindowButTheHeld_andTheReleased(t *testing.T) {
	ownMailbox("13")
	toDelete()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":5},{"rows_affected":0}]}`}
	out := oh.RunMain(t, main, `{"mailbox_id":"`+mbox+`","after_seq":4,"through_seq":12,"held":[6,9],"release":[2,3]}`)
	if !strings.Contains(out, `"deleted":5`) {
		t.Fatalf("the count deleted: %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM deposits")
	// MUTATION: the held list not bound — the deposits the device cannot judge
	//   yet are deleted with the window, and lost for good.
	// MUTATION: the commit's own check dropped — a cursor ahead of the mailbox
	//   deletes the next deposits as they land.
	if got := oh.ArgsOf(ops, "DELETE FROM deposits"); got != `[[`+mbox+` 4 12 [6,9] [2,3] 12 `+mbox+`]]` {
		t.Fatalf("this mailbox, the window (4, 12] but 6 and 9, and 2 and 3, held in the commit: %s", got)
	}
	// The ack writes nothing about the push.
	// And the mailbox's filling mark, cleared under its low marks.
	if len(ops) != 4 || strings.Contains(strings.Join(oh.Host.TxOps, " "), "mailbox_seq SET") ||
		!strings.Contains(ops[3].SQL, "SET filling = 0") {
		t.Fatalf("the refund, the delete, the counters' clean-up and the mark, nothing else: %v", oh.Host.TxOps)
	}
	// MUTATION: another mailbox's mark cleared, or every mailbox's.
	if got := fmt.Sprint(ops[3].Args[:2]); got != `[`+mbox+` `+mbox+`]` {
		t.Fatalf("this mailbox's mark: %s", got)
	}
}

// The statement, run on SQLite with the server schema: tests/specs/mailbox-selective-ack-sql.test.ts.

func TestAck_aheadOfTheMailboxIsRefusedByName(t *testing.T) {
	ownMailbox("13")
	out := oh.RunMain(t, main, `{"mailbox_id":"`+mbox+`","after_seq":0,"through_seq":13,"held":[],"release":[]}`)
	// MUTATION: an ack ahead deleted — the next deposits lost as they come.
	if !strings.Contains(out, `"reason":"ack_ahead"`) || !oh.WroteNothing() {
		t.Fatalf("refused: %s", out)
	}
}

// The server refuses a malformed list by name, and writes nothing.
func TestAck_malformedRequestsAreRefusedByName(t *testing.T) {
	long := make([]string, oh.MailboxAckMaxListed+1)
	for i := range long {
		long[i] = fmt.Sprint(i + 1)
	}
	cases := map[string]string{
		`{"mailbox_id":"` + mbox + `","after_seq":0,"held":[],"release":[]}`:                 "through_seq",
		`{"mailbox_id":"` + mbox + `","after_seq":0,"through_seq":0,"held":[],"release":[]}`: "through_seq",
		// The old shape, a cursor alone: refused, never read as "nothing held".
		`{"mailbox_id":"` + mbox + `","through_seq":12}`:                                                                        "after_seq",
		`{"mailbox_id":"` + mbox + `","after_seq":-1,"through_seq":12,"held":[],"release":[]}`:                                  "after_seq",
		`{"mailbox_id":"` + mbox + `","after_seq":13,"through_seq":12,"held":[],"release":[]}`:                                  "after_seq",
		`{"mailbox_id":"` + mbox + `","after_seq":4,"through_seq":12,"release":[]}`:                                             "held",
		`{"mailbox_id":"` + mbox + `","after_seq":4,"through_seq":12,"held":[4],"release":[]}`:                                  "held",
		`{"mailbox_id":"` + mbox + `","after_seq":4,"through_seq":12,"held":[13],"release":[]}`:                                 "held",
		`{"mailbox_id":"` + mbox + `","after_seq":4,"through_seq":12,"held":[7,6],"release":[]}`:                                "held",
		`{"mailbox_id":"` + mbox + `","after_seq":4,"through_seq":12,"held":[6,6],"release":[]}`:                                "held",
		`{"mailbox_id":"` + mbox + `","after_seq":400,"through_seq":800,"held":[` + strings.Join(long, ",") + `],"release":[]}`: "held",
		`{"mailbox_id":"` + mbox + `","after_seq":4,"through_seq":12,"held":[]}`:                                                "release",
		`{"mailbox_id":"` + mbox + `","after_seq":4,"through_seq":12,"held":[],"release":[5]}`:                                  "release",
		`{"mailbox_id":"` + mbox + `","after_seq":4,"through_seq":12,"held":[],"release":[0]}`:                                  "release",
		`{"mailbox_id":"` + mbox + `","after_seq":4,"through_seq":12,"held":[],"release":[3,2]}`:                                "release",
	}
	cases[`{"after_seq":4,"through_seq":12,"held":[],"release":[]}`] = "mailbox_id"
	cases[`{"mailbox_id":"B","after_seq":4,"through_seq":12,"held":[],"release":[]}`] = "mailbox_id"
	for body, reason := range cases {
		ownMailbox("900")
		out := oh.RunMain(t, main, body)
		if !strings.Contains(out, `"reason":"`+reason+`"`) || !oh.WroteNothing() {
			t.Fatalf("%s: want %s, got %s", body, reason, out)
		}
	}
}

// A release-only ack: an empty window, the earlier held deposits now settled.
func TestAck_anEmptyWindowReleases(t *testing.T) {
	ownMailbox("13")
	toDelete()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":0}]}`}
	out := oh.RunMain(t, main, `{"mailbox_id":"`+mbox+`","after_seq":12,"through_seq":12,"held":[],"release":[7]}`)
	if !strings.Contains(out, `"deleted":1`) {
		t.Fatalf("released: %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM deposits")
	if got := oh.ArgsOf(ops, "DELETE FROM deposits"); got != `[[`+mbox+` 12 12 [] [7] 12 `+mbox+`]]` {
		t.Fatalf("an empty window and the release: %s", got)
	}
}

// The window of a replaced mailbox: refused by name, nothing deleted.
func TestAck_aWindowOfAnotherMailboxIsRefusedByName(t *testing.T) {
	ownMailbox("13")
	other := strings.Repeat("c", 32)
	out := oh.RunMain(t, main, `{"mailbox_id":"`+other+`","after_seq":0,"through_seq":12,"held":[],"release":[]}`)
	// MUTATION: the mailbox not compared — the old window deletes the new mailbox's unread deposits.
	if !strings.Contains(out, `"code":"MAILBOX_REPLACED"`) || !oh.WroteNothing() {
		t.Fatalf("refused: %s", out)
	}
}

// THE ACK REFUNDS EACH DOOR ITS OWN DEPOSITS: the rows it
// deletes are read first, grouped by the counter their refund maps back to, and
// each counter is lowered in the commit BEFORE the delete, by the deposits
// still there; a refund that maps nowhere is said by step and skipped; a
// deposit stored before the counters carries none and refunds nothing.
func TestAck_refundsEachDoorItsOwn_beforeTheDelete(t *testing.T) {
	ownMailbox("13")
	doorA, doorB := strings.Repeat("a", 32), strings.Repeat("c", 32)
	toDelete([3]string{"5", strings.Repeat("1", 32), doorA}, [3]string{"7", strings.Repeat("2", 32), doorB},
		[3]string{"8", strings.Repeat("3", 32), doorA}, [3]string{"9", strings.Repeat("4", 32), ""})
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":2},{"rows_affected":4},{"rows_affected":1}]}`}
	out := oh.RunMain(t, main, `{"mailbox_id":"`+mbox+`","after_seq":4,"through_seq":12,"held":[6],"release":[]}`)
	if !strings.Contains(out, `"deleted":4`) {
		t.Fatalf("the delete's count, not a refund's: %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE mailbox_door_stored", "DELETE FROM deposits", "DELETE FROM mailbox_door_stored")
	key := oh.TestMailboxRefundKey()
	ta, tb := oh.DoorStoredTag(key, doorA), oh.DoorStoredTag(key, doorB)
	// MUTATION: the refunds after the delete — they count nothing, the counters never come down.
	if len(ops) != 4 || !strings.HasPrefix(ops[0].SQL, "UPDATE mailbox_door_stored") ||
		!strings.HasPrefix(strings.TrimSpace(ops[1].SQL), "DELETE FROM deposits") {
		t.Fatalf("the counters, then the delete, then the clean-up: %v", oh.Host.TxOps)
	}
	// MUTATION: one counter for every deposit — a contact's deposits refund another contact's door.
	// MUTATION: the uncounted deposit (no refund) listed — a counter lowered for a deposit never charged.
	list := `[{"m":"` + mbox + `","s":5,"t":"` + ta + `"},{"m":"` + mbox + `","s":7,"t":"` + tb + `"},{"m":"` +
		mbox + `","s":8,"t":"` + ta + `"}]`
	if got := fmt.Sprint(ops[0].Args); got != fmt.Sprint([]interface{}{list, list, list}) {
		t.Fatalf("each deposit with its own door's counter: %s", got)
	}
	// The SQL's arithmetic (by deposits still there, a second ack refunds nothing) runs on
	// SQLite in tests/specs/mailbox-selective-ack-sql.test.ts.
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, ta) || strings.Contains(l, tb) {
			t.Fatalf("a tag in the log: %q", l)
		}
	}
}

// No key: refused by name, retryable, nothing deleted.
func TestAck_noRefundKeyDeletesNothing(t *testing.T) {
	ownMailbox("13")
	delete(oh.Host.Secrets, oh.MailboxRefundKeySecret)
	out := oh.RunMain(t, main, `{"mailbox_id":"`+mbox+`","after_seq":4,"through_seq":12,"held":[],"release":[]}`)
	if !strings.Contains(out, `"reason":"mailbox_refund_key_missing"`) || !oh.WroteNothing() {
		t.Fatalf("named: %s", out)
	}
}

func TestAck_vector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-ack-ops.json", []oh.OpsVectorEntry{
		{Name: "own mailbox", Kind: "query", SQL: oh.OwnMailboxSQL},
		{Name: "position", Kind: "query", SQL: nextSeqSQL},
		{Name: "delete acked", Kind: "exec", SQL: ackDeleteSQL},
		{Name: "acked rows", Kind: "query", SQL: ackRowsSQL},
		{Name: "refund door", Kind: "exec", SQL: oh.DoorStoredRefundSQL},
		{Name: "clean doors", Kind: "exec", SQL: oh.DoorStoredCleanSQL},
	})
}
