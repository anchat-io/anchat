//go:build !wasip1

// Sequence allocation and the auth gate.
//
// Two invariants the whole sync model rests on, neither reachable by `go vet`:
//
//   - NextSeq must be monotonic per topic. A duplicate or a gap corrupts every
//     consumer's cursor: the client advances last_seq past a seq it never
//     applied, and that event is gone from that device's perspective while
//     still present on the server.
//   - JwtSubjectUserID is the identity every handler authorises against. It
//     exists because GetCallerWallet returns the NAMESPACE when an X-API-Key is
//     also present — so a handler that used the wrong one would
//     authorise the namespace as if it were the user.
//
// RULE FOR THIS FILE: every assertion traces to a shipped bug or to a contract
// the source states.
package oramahost

import (
	"strings"
	"testing"
)

// -----------------------------------------------------------------------------
// NextSeq
// -----------------------------------------------------------------------------

func TestNextSeq_seedsThenIncrementsThenReads(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1 // the UPDATE matched
	Host.QueryResults = []string{`[{"next_seq":1}]`}

	seq := NextSeq("conversation/c1")

	if seq != 1 {
		t.Fatalf("want seq 1, got %d", seq)
	}
	// Order matters and is the whole mechanism: seed the row if absent,
	// increment it, then read back what THIS caller was allocated. Reading
	// before incrementing would hand the same seq to two concurrent writers.
	if len(Host.Executes) != 2 {
		t.Fatalf("want seed + increment, got %d statements", len(Host.Executes))
	}
	if !strings.Contains(Host.Executes[0].Query, "INSERT INTO event_seq") {
		t.Fatalf("first statement must seed the row, got: %s", Host.Executes[0].Query)
	}
	if !strings.Contains(Host.Executes[1].Query, "next_seq = next_seq + 1") {
		t.Fatalf("second must increment, got: %s", Host.Executes[1].Query)
	}
}

func TestNextSeq_seedIsIdempotent(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1
	Host.QueryResults = []string{`[{"next_seq":5}]`}

	NextSeq("conversation/c1")

	// ON CONFLICT DO NOTHING, not a plain INSERT. Without it the second event
	// on a topic fails the primary key and the whole write is lost.
	if !strings.Contains(Host.Executes[0].Query, "ON CONFLICT") {
		t.Fatalf("seed must be conflict-tolerant, got: %s", Host.Executes[0].Query)
	}
}

func TestNextSeq_returnsZeroWhenTheIncrementMatchedNothing(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 0 // UPDATE matched no row — the topic vanished under us
	Host.QueryResults = []string{`[{"next_seq":9}]`}

	seq := NextSeq("conversation/c1")

	// It must NOT fall through and return whatever the SELECT finds. That value
	// belongs to somebody else's allocation; handing it out would put two events
	// on the same seq, and the second one is invisible to every consumer.
	if seq != 0 {
		t.Fatalf("a failed increment must yield 0, got %d", seq)
	}
}

func TestNextSeq_emptyTopicNeverTouchesTheTable(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1

	if seq := NextSeq(""); seq != 0 {
		t.Fatalf("empty topic must yield 0, got %d", seq)
	}
	// An empty topic reaching SQL would create a shared "" row that every
	// keyless caller then increments — one counter for unrelated streams.
	if len(Host.Executes) != 0 {
		t.Fatalf("empty topic must not write, got %d statements", len(Host.Executes))
	}
}

func TestNextSeq_isPerTopic(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1
	Host.QueryResults = []string{`[{"next_seq":1}]`, `[{"next_seq":1}]`}

	NextSeq("conversation/c1")
	NextSeq("conversation/c2")

	// Every statement must bind its own topic. A counter shared across topics
	// would make one conversation's traffic advance another's cursor.
	if !strings.Contains(Host.Executes[0].Args, "conversation/c1") {
		t.Fatalf("first allocation bound the wrong topic: %s", Host.Executes[0].Args)
	}
	if !strings.Contains(Host.Executes[2].Args, "conversation/c2") {
		t.Fatalf("second allocation bound the wrong topic: %s", Host.Executes[2].Args)
	}
}

// -----------------------------------------------------------------------------
// JwtSubjectUserID
// -----------------------------------------------------------------------------

func TestJwtSubjectUserID_resolvesTheWalletToAUser(t *testing.T) {
	ResetHost()
	Host.CallerJWT = "7xKXtg2CW3..."
	Host.QueryResults = []string{`[{"user_id":"u-1"}]`}

	if got := JwtSubjectUserID(); got != "u-1" {
		t.Fatalf("want u-1, got %q", got)
	}
}

func TestJwtSubjectUserID_readsTheJWTSubjectNotTheCallerWallet(t *testing.T) {
	ResetHost()
	// The shipped bug's shape: an API key is present, so GetCallerWallet would
	// return the NAMESPACE. Only the JWT subject is the user.
	Host.CallerWallet = "other-ns"
	Host.CallerJWT = "7xKXtg2CW3..."
	Host.QueryResults = []string{`[{"user_id":"u-1"}]`}

	JwtSubjectUserID()

	if !strings.Contains(Host.Queries[0].Args, "7xKXtg2CW3") {
		t.Fatalf("must resolve the JWT subject, got args: %s", Host.Queries[0].Args)
	}
	if strings.Contains(Host.Queries[0].Args, "other-ns") {
		t.Fatalf("resolved the namespace instead of the user")
	}
}

func TestJwtSubjectUserID_emptyOnNoJWTAndOnNoRow(t *testing.T) {
	ResetHost()
	if got := JwtSubjectUserID(); got != "" {
		t.Fatalf("no JWT must yield empty, got %q", got)
	}
	if len(Host.Queries) != 0 {
		t.Fatalf("no JWT must not query, got %d", len(Host.Queries))
	}

	// An unknown wallet is also empty — never a partial or defaulted identity.
	// Handlers branch on `caller == ""` to reject, so anything else here is an
	// authentication bypass.
	ResetHost()
	Host.CallerJWT = "unknown-wallet"
	Host.QueryResults = []string{`[]`}
	if got := JwtSubjectUserID(); got != "" {
		t.Fatalf("unknown wallet must yield empty, got %q", got)
	}
}

// SeqAllocOpsMany — the statement-count fix that made a large group sendable
// again. message.create fans out to one topic per participant, so the per-topic
// form emitted 2*(N+2) statements; at 23 participants that was 50 of the ~105
// in one Raft commit, and the commit stopped completing on testnet with
// `db_transaction: host returned empty envelope` while 3-member conversations
// committed in 85ms beside it.
//
// What must hold is that this is a pure count reduction: same seeds, same
// bumps, same order. If it drifts from SeqAllocOps the seqs drift, and a seq
// that skips or repeats corrupts every consumer's cursor.

func TestSeqAllocOpsMany_isTwoStatementsRegardlessOfTopicCount(t *testing.T) {
	for _, n := range []int{1, 5, 25} {
		topics := make([]string, n)
		for i := range topics {
			topics[i] = "user/" + itoaTest(i) + "/feed"
		}
		if got := len(SeqAllocOpsMany(topics)); got != 2 {
			t.Fatalf("%d topics must still be 2 statements, got %d", n, got)
		}
	}
}

func TestSeqAllocOpsMany_seedsBeforeItBumps(t *testing.T) {
	ops := SeqAllocOpsMany([]string{"a", "b"})
	// Order is load-bearing: a bump before the seed would miss a topic that has
	// no row yet, and that topic's first event would then claim a seq nobody
	// allocated.
	if !containsTest(ops[0].SQL, "INSERT INTO event_seq") {
		t.Fatalf("first statement must seed, got: %s", ops[0].SQL)
	}
	if !containsTest(ops[1].SQL, "UPDATE event_seq") {
		t.Fatalf("second statement must bump, got: %s", ops[1].SQL)
	}
}

func TestSeqAllocOpsMany_carriesEveryTopicInBothStatements(t *testing.T) {
	topics := []string{"conversation/x", "user/u1/feed", "messages:new"}
	ops := SeqAllocOpsMany(topics)
	// A topic dropped from either statement is a topic whose seq never advances
	// — silently, for that one member.
	for i, op := range ops {
		if len(op.Args) != len(topics) {
			t.Fatalf("statement %d carries %d args, want %d", i, len(op.Args), len(topics))
		}
	}
}

func TestSeqAllocOpsMany_emptyIsNoStatements(t *testing.T) {
	if ops := SeqAllocOpsMany(nil); ops != nil {
		t.Fatalf("no topics must emit no statements, got %d", len(ops))
	}
}

func itoaTest(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

func containsTest(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
