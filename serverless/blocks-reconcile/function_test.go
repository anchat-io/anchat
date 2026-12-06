//go:build !wasip1

// blocks.reconcile hands the caller the server's blocks as they stand
// (tickets 3173, 3179): the caller's group blocks. A person's block is an
// account record, and so is a person's calls block: the server
// holds neither, so the person blocked is told nothing at all.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func reconcile(t *testing.T, batch string) (string, []oh.TxOp) {
	t.Helper()
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-v"
	oh.Host.QueryResults = []string{`[{"user_id":"V"}]`}
	oh.Host.BatchResults = []string{batch}
	ack := oh.RunMain(t, main, `{}`)
	var ops []oh.TxOp
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "group_blocks") {
			ops = oh.CommitWith(t, "group_blocks")
		}
	}
	return ack, ops
}

const emptyAnswer = `{"results":[{"rows":[]}]}`

// An empty set is the empty set: the client reconciles against it.
func TestReconcile_anEmptyReadIsAnEmptySetNeverNull(t *testing.T) {
	ack, _ := reconcile(t, emptyAnswer)
	for _, key := range []string{`"group_blocks":[]`} {
		if !strings.Contains(ack, key) {
			t.Fatalf("want %s in %s", key, ack)
		}
	}
}

// A read that failed is said, never answered as no blocks.
func TestReconcile_aFailedReadIsAnErrorNotAnEmptySet(t *testing.T) {
	ack, _ := reconcile(t, "")
	if !strings.Contains(ack, `"ok":false`) {
		t.Fatalf("a failed read must not answer; got %s", ack)
	}
}

// No person's block is read or answered — neither the
// caller's (an account record) nor anyone's of the caller (the person blocked
// learns nothing).
func TestReconcile_noPersonsBlockIsReadOrAnswered(t *testing.T) {
	ack, _ := reconcile(t, emptyAnswer)
	// MUTATION: the user_blocks reads restored — a table the server no longer
	// has, and a blocked account told who blocked it.
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "user_blocks") {
			t.Fatalf("no person's block is read: %s", raw)
		}
	}
	if strings.Contains(ack, "user_blocks") {
		t.Fatalf("no person's block is answered: %s", ack)
	}
}

// Ended blocks are not sent — they grew without limit, and a
// blocker looping block/unblock could swell the answer of the person blocked.
func TestReconcile_noEndedBlockIsSent(t *testing.T) {
	_, ops := reconcile(t, emptyAnswer)
	for _, op := range ops {
		if strings.Contains(op.SQL, "block_tombstones") {
			t.Fatalf("the answer must hold standing blocks only; got %s", op.SQL)
		}
	}
}

// Group blocks are the blocker's alone; no calls block is read or answered
// (an account record and a door flag).
func TestReconcile_groupBlocksAreTheBlockersAloneAndNoCallsBlockIsRead(t *testing.T) {
	ack, ops := reconcile(t, emptyAnswer)
	if g := oh.SQLOf(ops, "FROM group_blocks"); !strings.Contains(g, "WHERE user_id = ?") || strings.Contains(g, " OR ") {
		t.Fatalf("group blocks are the blocker's alone; got %s", g)
	}
	// MUTATION: the call_blocks read restored — a pair the server no longer
	// keeps, and every device's call blocks wiped by a reconcile that lists none.
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "call_blocks") {
			t.Fatalf("no calls block is read: %s", raw)
		}
	}
	if strings.Contains(ack, "call_blocks") {
		t.Fatalf("no calls block is answered: %s", ack)
	}
}

// A standing group block carries the name recorded when it was made — never the live
// conversation's, which would hand anyone who blocked
// a group by its id the group's current name.
func TestReconcile_aGroupBlockCarriesTheNameItWasMadeWith(t *testing.T) {
	_, ops := reconcile(t, emptyAnswer)
	g := oh.SQLOf(ops, "FROM group_blocks")
	if !strings.Contains(g, "server_seq, name") || strings.Contains(g, "conversations") {
		t.Fatalf("a group block carries its own recorded name, not the conversation's; got %s", g)
	}
}
