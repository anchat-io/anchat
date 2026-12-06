//go:build !wasip1

// A message's mentions are cut, before it is written, to who can be mentioned
// in its conversation: current accepted members not hidden by Ghost Trail
// (oramahost/ghosttrail.go). The row and its event carry the cut list; the
// statement that decides it is executed in tests/specs/mention-filter-sql.test.ts.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const mentioning = `{"message_id":"m-1","conversation_id":"c-1","sender_id":"user-1",` +
	`"encrypted_content":"AAAA","encryption_version":4,"sent_at":"2026-09-24T12:00:00.000Z",` +
	`"sender_device_id":"ios-b","version_id":"0123456789abcdef0123456789abcdef",` +
	`"metadata":"{\"mentioned_user_ids\":[\"user-2\",\"ghost\",\"stranger\"],\"reply_preview\":{\"id\":\"m-0\"}}"}`

// sendsMentioning scripts a send whose batch answers who can be mentioned with
// `mentionable` (a rows array, or "" for a read that failed).
func sendsMentioning(mentionable string) {
	sends()
	read := `{"rows":` + mentionable + `}`
	if mentionable == "" {
		read = `{"rows":[],"error":"leader unavailable"}`
	}
	b := oh.Host.BatchResults[0]
	oh.Host.BatchResults[0] = b[:len(b)-2] + `,` + read + `]}`
}

func TestCreate_mentionsAreCutForTheRowAndTheEventAlike(t *testing.T) {
	sendsMentioning(`[{"user_id":"user-2"}]`)

	out := oh.RunMain(t, main, mentioning)

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the message lands, never refused for a mention; got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO messages", "INSERT INTO events")
	row := oh.ArgsOf(ops, "INSERT INTO messages")
	if !strings.Contains(row, `{"mentioned_user_ids":["user-2"],"reply_preview":{"id":"m-0"}}`) {
		t.Fatalf("the row keeps the mentionable and every other key; got %s", row)
	}
	// MUTATION: the cut list on the row and the sender's list on the event —
	// every member's pill and the push follow the event.
	event := oh.ArgsOf(ops, "INSERT INTO events")
	if !strings.Contains(event, `\"mentioned_user_ids\":[\"user-2\"]`) || strings.Contains(event, "ghost") ||
		strings.Contains(event, "stranger") {
		t.Fatalf("the event carries the cut list; got %s", event)
	}
}

func TestCreate_whoCanBeMentionedIsReadInTheSameRoundTrip(t *testing.T) {
	sendsMentioning(`[]`)
	oh.RunMain(t, main, mentioning)

	q := oh.MentionableQuery("c-1", []string{"user-2", "ghost", "stranger"})
	found := false
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "FROM json_each(?) j") && strings.Contains(raw, "conversation_participants mp") {
			found = strings.Contains(raw, `[\"user-2\",\"ghost\",\"stranger\"]`)
		}
	}
	// MUTATION: the read dropped (the sender's list stored as sent).
	if !found || !strings.Contains(q.SQL, "NOT "+oh.HiddenInSQL("j.value", "?")) {
		t.Fatalf("the mentionable are read with the batch, hidden members left out; tx %v", oh.Host.TxOps)
	}
	// No one left: an empty list, never the sender's.
	if row := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO messages"), "INSERT INTO messages"); !strings.Contains(row, `"mentioned_user_ids":[]`) {
		t.Fatalf("nobody mentionable is an empty list; got %s", row)
	}
}

func TestCreate_aMentionReadThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	sendsMentioning("")

	out := oh.RunMain(t, main, mentioning)

	// MUTATION: a failed read taken for "everyone can be mentioned".
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("refused retryably; got %s", out)
	}
	storedNothing(t)
}

func TestCreate_aMessageThatMentionsNobodyReadsNothingMore(t *testing.T) {
	sends()
	oh.RunMain(t, main, send)
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "FROM json_each(?) j") {
			t.Fatalf("no mention, no read: %s", raw)
		}
	}
}
