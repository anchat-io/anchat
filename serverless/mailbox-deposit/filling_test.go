//go:build !wasip1

// The deposit that takes a room of the mailbox past its high mark
// tells the mailbox's own device ONCE (oramahost/mailboxfilling.go).
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const fillingTopic = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

// landedWithMark is a landed deposit's commit whose mark statement affected
// `marked` rows (1: this deposit crossed).
func landedWithMark(marked string) string {
	return `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":1},` +
		`{"rows_affected":` + marked + `},{"rows_affected":1},{"rows":[{"seq":42}]}]}`
}

func fillingPushes(t *testing.T) []map[string]interface{} {
	t.Helper()
	var out []map[string]interface{}
	for _, p := range oh.PushesTo(t, "apns") {
		if d, _ := p["data"].(map[string]interface{}); d["type"] == oh.WakeMailboxFilling {
			out = append(out, p)
		}
	}
	return out
}

func TestFilling_theDepositThatCrossesTellsTheDeviceOnce(t *testing.T) {
	s := openContact()
	s.commit = landedWithMark("1")
	s.script()
	oh.Host.QueryResults = []string{`{"rows":[{"push_topic_id":"` + fillingTopic + `","push_provider":"apns","push_tag":"` + oh.TestPushTag + `"}]}`}
	out := oh.RunMain(t, main, body(map[string]interface{}{"urgent": false}))
	if out != accepted {
		t.Fatalf("the deposit lands as any: %s", out)
	}
	got := fillingPushes(t)
	// MUTATION: the crossing not told — a phone that is not draining learns only
	// from its senders' MAILBOX_FULL.
	if len(got) != 1 || oh.Host.Pushes[0].UserID != "topic:"+fillingTopic {
		t.Fatalf("one filling wake to the mailbox's own device: %v", oh.Host.Pushes)
	}
	d := got[0]["data"].(map[string]interface{})
	if d["t"] != oh.TestPushTag || d["p"] != nil || len(d) != 4 {
		t.Fatalf("{v, type, t} and the extension flag only: %v", d)
	}
	if n := oh.AssertPushesContentFree(t, mbox); n != 1 {
		t.Fatalf("judged %d", n)
	}
	// The mark statement is the deposit's own, held to its landing and set
	// only while it is 0, after the door's charge.
	ops := oh.CommitWith(t, "UPDATE mailboxes SET filling = 1", "INSERT INTO mailbox_door_stored")
	charged, marked := -1, -1
	for i, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO mailbox_door_stored") {
			charged = i
		}
		if strings.Contains(op.SQL, "SET filling = 1") {
			marked = i
			// MUTATION: not held to the landing — a refused deposit tells.
			if !strings.Contains(op.SQL, "filling = 0") || !strings.Contains(op.SQL, "d.seq = s.next_seq") {
				t.Fatalf("set once, held to the landing: %s", op.SQL)
			}
		}
	}
	// MUTATION: the mark before the charge — the door's counter misses this deposit.
	if marked != charged+1 {
		t.Fatalf("the mark follows the door's charge: %d after %d", marked, charged)
	}
}

// Staying above the mark: the commit's mark statement changes nothing (it is
// set already), and nothing is told.
func TestFilling_stayingAboveTellsNothingMore(t *testing.T) {
	s := openContact()
	s.commit = landedWithMark("0")
	out := run(t, s, body(map[string]interface{}{"urgent": false}))
	if out != accepted {
		t.Fatalf("landed: %s", out)
	}
	// MUTATION: told on every deposit above the mark.
	if len(oh.Host.Pushes) != 0 {
		t.Fatalf("nothing told: %v", oh.Host.Pushes)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "push_topic_id") {
			t.Fatalf("no topic read: %v", q)
		}
	}
}

// A send whose transport failed gives the mark back, so the next deposit
// above the mark tries again; a device with no topic keeps it.
func TestFilling_aFailedSendGivesTheMarkBack(t *testing.T) {
	s := openContact()
	s.commit = landedWithMark("1")
	s.script()
	oh.Host.QueryResults = []string{`{"rows":[{"push_topic_id":"` + fillingTopic + `","push_provider":"apns","push_tag":"` + oh.TestPushTag + `"}]}`}
	oh.Host.PushResults = []string{"TRANSPORT"}
	oh.RunMain(t, main, body(map[string]interface{}{"urgent": false}))
	unmarked := false
	for _, e := range oh.Host.Executes {
		if strings.Contains(e.Query, "SET filling = 0") {
			unmarked = true
		}
	}
	if !unmarked {
		t.Fatalf("the mark is given back: %v", oh.Host.Executes)
	}

	s.script()
	oh.Host.QueryResults = []string{`{"rows":[{"push_topic_id":"","push_provider":"","push_tag":""}]}`}
	oh.RunMain(t, main, body(map[string]interface{}{"urgent": false}))
	if len(oh.Host.Pushes) != 0 || len(oh.Host.Executes) != 0 {
		t.Fatalf("no topic: nothing sent, the mark kept: %v %v", oh.Host.Pushes, oh.Host.Executes)
	}
}
