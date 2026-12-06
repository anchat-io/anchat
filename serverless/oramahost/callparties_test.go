//go:build !wasip1

// A call's frames reach its current parties, read when each is sent: the read names the caller's standing — a party, a former one,
// never one — and whom to deliver to; a failed read is not a refusal. The
// statement itself is executed on real SQLite by tests/specs/call-parties-sql.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCallSignalTopic_isUnderTheUser(t *testing.T) {
	if got := CallSignalTopic("u-1"); got != "user/u-1/call-signal" {
		t.Fatalf("CallSignalTopic = %q", got)
	}
	// The inbox is the user's own topic: the router bridges it to that user's
	// sockets alone, as every topic under a user.
	if allowed, ok := TopicAccess("u-1", CallSignalTopic("u-1")); !allowed || !ok {
		t.Fatalf("the owner hears their inbox: allowed=%v ok=%v", allowed, ok)
	}
	// MUTATION: an inbox open to another account hands every call's frames
	// to whoever names the user.
	if allowed, ok := TopicAccess("u-2", CallSignalTopic("u-1")); allowed || !ok {
		t.Fatalf("another account does not: allowed=%v ok=%v", allowed, ok)
	}
}

func TestTopicAccess_aCallTopicIsNobodysAndCostsNoRead(t *testing.T) {
	ResetHost()
	for _, topic := range []string{"call/c-1", "call/", "call/c-1/x"} {
		// MUTATION: the branch kept — a subscription to a call checked
		// once, then held for as long as the socket.
		if allowed, ok := TopicAccess("user-a", topic); allowed || !ok {
			t.Fatalf("%s: allowed=%v ok=%v", topic, allowed, ok)
		}
	}
	if len(Host.Queries) != 0 {
		t.Fatalf("no read for a topic nobody subscribes to, got %d", len(Host.Queries))
	}
}

func TestCallPartiesOf_aPartyGetsEveryOtherCurrentPartySorted(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"carol","current":1},{"user_id":"alice","current":1},{"user_id":"bob","current":1}]`}
	got, ok := CallPartiesOf("alice", "s-1")
	if !ok || got.Standing != CallParty {
		t.Fatalf("alice is a party: %+v ok=%v", got, ok)
	}
	// MUTATION: the caller left among the recipients — a sender hears their
	// own frames back on every device.
	if strings.Join(got.Recipients, ",") != "bob,carol" {
		t.Fatalf("recipients are the others, sorted: %v", got.Recipients)
	}
	if q := Host.Queries[0]; q.Query != callPartiesSQL || q.Args != `["s-1","alice"]` {
		t.Fatalf("one read, about the call and the caller: %s %s", q.Query, q.Args)
	}
}

func TestCallPartiesOf_aFormerPartyIsToldApartAndDeliversToNobody(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"bob","current":1},{"user_id":"alice","current":0}]`}
	got, ok := CallPartiesOf("alice", "s-1")
	// MUTATION: a former party answered as never one (or as one) — "it ended"
	// and "never" share one answer.
	if !ok || got.Standing != FormerCallParty {
		t.Fatalf("alice was a party: %+v", got)
	}
	// MUTATION: a former party's frame still delivered to those still in it.
	if len(got.Recipients) != 0 {
		t.Fatalf("a former party reaches no one: %v", got.Recipients)
	}
}

func TestCallPartiesOf_neverAPartyReachesNobody(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"bob","current":1},{"user_id":"carol","current":1}]`}
	got, ok := CallPartiesOf("mallory", "s-1")
	// MUTATION: delivering for any caller the call has parties — the open
	// relay this replaced.
	if !ok || got.Standing != NotACallParty || len(got.Recipients) != 0 {
		t.Fatalf("mallory is no party: %+v", got)
	}
}

func TestCallPartiesOf_aFailedReadIsNotARefusal(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{``}
	if _, ok := CallPartiesOf("alice", "c-1"); ok {
		t.Fatal("a failed read must say so")
	}
}

func TestCallPartiesOf_noOneIsAPartyToNothing(t *testing.T) {
	ResetHost()
	for _, c := range [][2]string{{"", "c-1"}, {"user-a", ""}} {
		if got, ok := CallPartiesOf(c[0], c[1]); got.Standing != NotACallParty || !ok {
			t.Fatalf("CallPartiesOf(%q, %q): %+v ok=%v", c[0], c[1], got, ok)
		}
	}
	if len(Host.Queries) != 0 {
		t.Fatal("an empty id needs no read")
	}
}

// The statement, for tests/specs/call-parties-sql to EXECUTE.
// WRITE_CALL_PARTIES_VECTOR=1 go test -run TestCallParties_vector .
func TestCallParties_vector(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"kind": "query", "name": "parties", "sql": callPartiesSQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "call-parties-ops.json")
	if os.Getenv("WRITE_CALL_PARTIES_VECTOR") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the call-parties statement changed: WRITE_CALL_PARTIES_VECTOR=1 go test -run TestCallParties_vector .")
	}
}
