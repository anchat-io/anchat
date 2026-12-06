//go:build !wasip1

// A block is the state of a pair, judged by what its device knew,
// committed as a client write (blockwrite.go). These hold the
// commit's shape — every guard inside the write it guards, every announcement
// told by the commit that applied. What the SQL does, and the answer it builds,
// is executed in tests/specs/block-ops-sql.test.ts (blocks_vectors_test.go).
package oramahost

import (
	"strings"
	"testing"
)

// blockA is a group block, the one kind the server still holds: a person's
// block left it, and so did a person's calls block (both account
// records).
var blockA = BlockValue{Kind: BlockGroup, Owner: "V", Target: "conv-1", At: "2026-10-08T10:00:00.000Z"}

const blockTestBase = uint64(4)

// commitBlockForTest commits the pair's change the way the block functions do:
// the decision's guard (and, for a block, the target's existence), its answer.
func commitBlockForTest(w ClientWrite, d Decision, b BlockValue, end bool, notices []BlockNotice) {
	part := BlockChange(w, d, b, end, notices, nil)
	write := Write{Home: BlocksTopic(b.Owner), Guard: d.Guard(), Change: part.Change, Owe: part.Owe}
	refused := d.Refusal()
	if !end {
		alive := b.AliveCond()
		write.Guard = d.Within(alive)
		refused = d.RefusalOr(alive, Refused("NOT_FOUND", BlockReasonTargetGone))
	}
	w.Commit(write, BlockAnswer(b, end, `json_object()`), refused)
}

func commitOps(t *testing.T, b BlockValue, end bool, notices []BlockNotice) []TxOp {
	t.Helper()
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	Host.TxResults = []string{TxAuto}
	CaptureAck(t, func() {
		w, done := BeginWrite("block.test", b.Owner, "change-1", b)
		if done {
			t.Fatal("a block never made answered at BeginWrite")
		}
		base := blockTestBase
		d, ok := b.Decide(b.Owner, &base)
		if !ok {
			t.Fatal("a decision with a base and a device opens")
		}
		commitBlockForTest(w, d, b, end, notices)
	})
	return CommitWith(t, "INSERT INTO idempotency_log", "UPDATE idempotency_log SET answer")
}

// The seq first, then the write, in one commit: the row carries the seq it is
// announced at, and the event exists exactly when the change does.
func TestBlock_theSeqIsAllocatedFirstInTheWritesCommit(t *testing.T) {
	ops := commitOps(t, blockA, false, nil)
	if !strings.Contains(ops[1].SQL, "UPDATE event_seq SET next_seq = next_seq + 1") ||
		!strings.Contains(ops[3].SQL, "INSERT INTO group_blocks") {
		t.Fatalf("the blocks topic's seq must be allocated before the write, the record between; ops %v", ops)
	}
	if got := ArgsOf(ops, "INSERT INTO group_blocks"); !strings.Contains(got, "user/V/blocks") {
		t.Fatalf("the row must record the owner's blocks-topic seq; got %s", got)
	}
}

// A block is judged by what its device knew, and records itself as the pair's
// last decision: the memory a late write is refused against (decisions.go).
func TestBlock_isJudgedByWhatItsDeviceKnewAndRecordsItself(t *testing.T) {
	for _, c := range []struct {
		b    BlockValue
		end  bool
		kind string
	}{
		{blockA, false, "block-group"},
		{blockA, true, "block-group"},
	} {
		ops := commitOps(t, c.b, c.end, nil)
		// MUTATION: the guard dropped, or the halves of a pair decided apart —
		// a block and its unblock must be ONE value, or a late block passes
		// over the unblock that followed it.
		if bad := DecidedBy(ops, "V", "user/V/blocks", c.kind, c.b.Target, nil, blockTestBase); bad != "" {
			t.Fatalf("%s end=%v: %s", c.kind, c.end, bad)
		}
	}
}

// The change is written under the write's own record: a refused (stale) change
// writes, announces and ends nothing.
func TestBlock_aChangeIsWrittenOnlyWhereItsGuardHeld(t *testing.T) {
	ops := commitOps(t, blockA, false, nil)
	sql := SQLOf(ops, "INSERT INTO group_blocks")
	for _, part := range []string{
		"FROM idempotency_log WHERE key = ? AND applied = 1",
		"ON CONFLICT(user_id, conversation_id) DO UPDATE SET",
	} {
		if !strings.Contains(sql, part) {
			t.Fatalf("the activation must hold %q; got %s", part, sql)
		}
	}
	// One row per pair, no instance and no tombstone.
	for _, op := range ops {
		if strings.Contains(op.SQL, "block_tombstones") || strings.Contains(op.SQL, "block_id") {
			t.Fatalf("a block has no instance and leaves no tombstone; got %s", op.SQL)
		}
	}
	// A block names what exists: the target is part of the GUARD, so a block of
	// a deleted group allocates no seq and announces nothing.
	record := SQLOf(ops, "INSERT INTO idempotency_log")
	if !strings.Contains(record, "FROM conversations WHERE conversation_id = ?") ||
		!strings.Contains(ArgsOf(ops, "INSERT INTO idempotency_log"), BlockReasonTargetGone) {
		t.Fatalf("a block of a gone target is refused by name in the guard; got %s", record)
	}
}

// An end deletes only the owner's pair. Nothing marks whether a block stood:
// that mark served the notice to the person blocked, gone with the person's
// block.
func TestBlock_anEndClearsTheOwnersPair(t *testing.T) {
	ops := commitOps(t, blockA, true, nil)
	// MUTATION: the stood mark brought back — a write nothing reads.
	if indexOf(ops, "INSERT INTO commit_marks") >= 0 || indexOf(ops, "DELETE FROM group_blocks") < 0 {
		t.Fatalf("an end deletes the row and marks nothing; ops %v", ops)
	}
	if got := SQLOf(ops, "DELETE FROM group_blocks"); !strings.Contains(got, "user_id = ? AND conversation_id = ?") ||
		!strings.Contains(got, "applied = 1") {
		t.Fatalf("only the owner's pair, and only where the change applied, is removed; got %s", got)
	}
	// An unblock needs no target: it clears a pair whose target is gone as well.
	if strings.Contains(SQLOf(ops, "INSERT INTO idempotency_log"), "FROM conversations WHERE") {
		t.Fatal("an unblock does not require its target to exist")
	}
}

// A notice is appended only when this commit applied the change.
func TestBlock_noticesAreWrittenOnlyWithTheChange(t *testing.T) {
	notices := []BlockNotice{
		{Topic: BlocksTopic("V"), Type: "group.unblocked", Data: map[string]interface{}{"v": 3}},
		{Topic: "user/V/feed", Type: "group.unblocked", Data: map[string]interface{}{"v": 3}},
	}
	ops := commitOps(t, blockA, true, notices)
	var events []TxOp
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO events") && !strings.Contains(op.SQL, "FROM fanout_owed") {
			events = append(events, op)
		}
	}
	if len(events) != 2 {
		t.Fatalf("want one event per notice; got %d", len(events))
	}
	for _, e := range events {
		if !strings.Contains(e.SQL, "FROM idempotency_log WHERE key = ? AND applied = 1") {
			t.Fatalf("an event must hold only where the change applied; got %s", e.SQL)
		}
	}
}

// Wakes go only where an event was written: each owed under the condition its
// notice's event was written on.
func TestBlock_wakesAreOwedOnlyWhereTheirEventIsWritten(t *testing.T) {
	notices := []BlockNotice{
		{Topic: BlocksTopic("V"), Type: "group.unblocked"},
		{Topic: "user/V/feed", Type: "group.unblocked"},
	}
	ops := commitOps(t, blockA, true, notices)
	var wakes []TxOp
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") {
			wakes = append(wakes, op)
		}
	}
	// MUTATION: a wake owed whatever the change wrote.
	for _, wk := range wakes {
		if !strings.Contains(wk.SQL, "FROM idempotency_log WHERE key = ? AND applied = 1") {
			t.Fatalf("a wake is owed only where the change applied; got %s", wk.SQL)
		}
	}
	if len(wakes) != 2 {
		t.Fatalf("one wake per notice; got %v", wakes)
	}
}

// The answer is built at the commit's end from the commit's own seq, never read
// after it.
func TestBlock_theAnswerIsBuiltInTheCommit(t *testing.T) {
	ops := commitOps(t, blockA, false, nil)
	answer := SQLOf(ops, "UPDATE idempotency_log SET answer")
	for _, part := range []string{"'state', 'active'", "(SELECT next_seq FROM event_seq WHERE topic = ?)"} {
		if !strings.Contains(answer, part) {
			t.Fatalf("the answer must hold %q; got %s", part, answer)
		}
	}
	if end := SQLOf(commitOps(t, blockA, true, nil), "UPDATE idempotency_log SET answer"); !strings.Contains(end, "'state', 'ended'") {
		t.Fatalf("an unblock answers ended; got %s", end)
	}
	for _, op := range ops {
		if strings.Contains(op.SQL, "UNION ALL") {
			t.Fatalf("nothing of the block is read back after its commit; got %s", op.SQL)
		}
	}
}

// THE BLOCK BUDGET: a block or unblock past the owner's hourly
// figure is refused RATE_LIMITED by name, with the seconds to wait, and nothing
// is written. Counting and recording are one statement under the owner's own key
// (the engine's statements are executed in tests/specs/user-lookups-budget-sql.test.ts).
func TestBlockBudget_chargesTheOwnersOwnKeyAndRefusesPastTheFigureByName(t *testing.T) {
	if BlockChangesPerHour != 40 || blockChangesPerDay != 200 {
		t.Fatalf("the figures are the ones justified in blockbudget.go; got %d/%d", BlockChangesPerHour, blockChangesPerDay)
	}
	ResetHost()
	Host.ClockMs = FakeNowMs()
	Host.TxResults = []string{spentTx}
	if !AckBlockBudgetSpent("V") {
		t.Fatal("a change under the budget goes on")
	}
	// MUTATION: the owner's blocks charged to the lookup budget (or to no one):
	// blocking a dozen accounts would spend the owner's lookups.
	if got := argsText(budgetOps(t, 0)[1]); !strings.HasPrefix(got, "block:V ") {
		t.Fatalf("the change is charged under the block key; got %s", got)
	}

	ResetHost()
	Host.ClockMs = FakeNowMs()
	now := FakeNowMs()
	Host.TxResults = []string{overBudgetTx}
	var stamps []map[string]interface{}
	for i := 0; i < BlockChangesPerHour; i++ {
		stamps = append(stamps, map[string]interface{}{"looked_up_at": now - 600000 + int64(i)*1000})
	}
	Host.BatchResults = []string{BatchOf(stamps, []map[string]interface{}{{"hour_limit": BlockChangesPerHour}})}
	out := captureAck(t, func() {
		if AckBlockBudgetSpent("V") {
			t.Fatal("over budget goes no further")
		}
	})
	for _, want := range []string{`"RATE_LIMITED"`, `"reason":"` + ReasonBlockBudget + `"`,
		`"retry_after":3000`, `"retryable":true`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
}

// indexOf is the position of the first op whose SQL holds the fragment, -1 for none.
func indexOf(ops []TxOp, fragment string) int {
	for i, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			return i
		}
	}
	return -1
}
