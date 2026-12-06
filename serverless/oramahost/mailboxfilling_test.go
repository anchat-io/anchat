//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// tests/vectors/mailbox-filling.json: the mark's two statements and their
// arguments at each mark, EXECUTED against the server
// schema by tests/specs/mailbox-filling-sql.test.ts: crossing once marks once,
// staying above marks nothing more, back under every low mark clears, and the
// next crossing marks again.
//
// WRITE_MAILBOX_FILLING_VECTORS=1 go test -count=1 -run TestMailboxFilling_vectors .
func TestMailboxFilling_vectors(t *testing.T) {
	mark := MailboxFillingMarkOp("MBOX", Cond{SQL: "1 = 1"})
	clear := MailboxFillingClearOp("MBOX")
	out, _ := json.MarshalIndent(map[string]interface{}{
		"_about":     "The filling mark (oramahost/mailboxfilling.go), written by mailboxfilling_test.go, executed by tests/specs/mailbox-filling-sql.test.ts. MBOX stands for the mailbox; the mark's landing condition is `1 = 1` here.",
		"mark_sql":   mark.SQL,
		"mark_args":  mark.Args,
		"clear_sql":  clear.SQL,
		"clear_args": clear.Args,
		"bounds": map[string]int{
			"door_deposits": DoorStoredMax, "door_classes": DoorStoredClassesMax,
			"mailbox_deposits": MailboxStoredMax, "mailbox_classes": MailboxStoredClassesMax,
			"shared_deposits": SharedDoorsStoredMax, "shared_classes": SharedDoorsClassesMax,
		},
		"high_percent": MailboxFillingHighPercent,
		"low_percent":  MailboxFillingLowPercent,
	}, "", "  ")
	path := filepath.Join("..", "..", "tests", "vectors", "mailbox-filling.json")
	if os.Getenv("WRITE_MAILBOX_FILLING_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil || string(want) != string(out)+"\n" {
		t.Fatalf("tests/vectors/mailbox-filling.json is stale: WRITE_MAILBOX_FILLING_VECTORS=1 go test -count=1 -run TestMailboxFilling_vectors . (%v)", err)
	}
}

// The low mark is under the high one in every room: a mailbox that just
// crossed is never cleared by its next ack (it would tell again at once).
func TestMailboxFilling_theMarksLeaveAGap(t *testing.T) {
	if MailboxFillingLowPercent >= MailboxFillingHighPercent {
		t.Fatal("the low mark under the high one")
	}
	high, low := fillingArgs(MailboxFillingHighPercent), fillingArgs(MailboxFillingLowPercent)
	for i := range high {
		if low[i].(int) >= high[i].(int) || low[i].(int) <= 0 {
			t.Fatalf("room %d: low %v, high %v", i, low[i], high[i])
		}
	}
}

func TestTellMailboxFilling_namesEveryOutcome(t *testing.T) {
	const topic = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	row := `{"rows":[{"push_topic_id":"` + topic + `","push_provider":"ntfy","push_tag":"` + TestPushTag + `"}]}`
	for name, c := range map[string]struct {
		rows, push string
		want       string
		givenBack  bool
	}{
		"sent": {row, "", FillingSent, false},
		// MUTATION: a wake that could not be built keeps the mark — nothing was sent.
		"not built":        {`{"rows":[{"push_topic_id":"not-a-topic","push_provider":"ntfy","push_tag":"` + TestPushTag + `"}]}`, "", FillingFailed, true},
		"no topic":         {`{"rows":[{"push_topic_id":"","push_provider":"","push_tag":""}]}`, "", FillingNoTopic, false},
		"transport failed": {row, "not json", FillingGivenBack, true},
		"read failed":      {"", "", FillingGivenBack, true},
		// MUTATION: the mark kept when no device took the wake — the device is never told
		// for the rest of the fill.
		"lapsed topic": {row, `{"ok":true,"devices_attempted":1,"devices_succeeded":0,"results":[{"success":false,"reason":"TopicNotFound"}]}`,
			FillingNotDelivered, true},
	} {
		ResetHost()
		Host.QueryResults = []string{c.rows}
		Host.PushResults = []string{c.push}
		if got := TellMailboxFilling("test", "m"); got != c.want {
			t.Errorf("%s: %q, want %q", name, got, c.want)
		}
		back := len(Host.Executes) == 1 && strings.Contains(Host.Executes[0].Query, "SET filling = 0")
		if back != c.givenBack {
			t.Errorf("%s: given back %v, want %v", name, back, c.givenBack)
		}
		if c.want == FillingSent {
			AssertPushesContentFree(t)
		}
	}
}

// The deposits are counted only past the counters' gate: while the
// mailbox's counters, summed, are under the smaller of the two counted rooms'
// marks, a deposit's mark statement reads `mailbox_door_stored` alone, and the
// gate is never over a counted room's mark (a room it lets pass unjudged would
// never mark). Executed against the schema by mailbox-filling-sql.test.ts.
func TestMailboxFilling_countsOnlyPastTheCountersGate(t *testing.T) {
	sql := MailboxFillingMarkSQL
	gate := strings.Index(sql, "SUM(ds.stored)")
	counted := strings.Index(sql, "FROM deposits")
	// MUTATION: the counts first — every unmarked deposit pays two passes over the mailbox.
	if gate < 0 || counted < 0 || gate > counted || !strings.Contains(sql[gate:counted], "AND ((SELECT COUNT(*)") {
		t.Fatalf("the deposits are counted behind the counters' gate: %s", sql)
	}
	for _, percent := range []int{MailboxFillingHighPercent, MailboxFillingLowPercent} {
		a := fillingArgs(percent)
		// MUTATION: the gate at the mailbox's mark — the shared doors' room never marks.
		for _, pair := range [][2]int{{2, 4}, {2, 6}, {3, 5}, {3, 7}} {
			if a[pair[0]].(int) > a[pair[1]].(int) {
				t.Fatalf("%d%%: gate arg %d (%v) over counted mark %d (%v)", percent, pair[0], a[pair[0]], pair[1], a[pair[1]])
			}
		}
	}
}
