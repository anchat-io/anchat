//go:build !wasip1

// An edit's mentions are cut, before it is written, to who can be mentioned in
// its conversation (oramahost/ghosttrail.go), as a send's are. The edit's event
// is built from the row, so it carries the cut list too.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const editMentioning = `{"message_id":"m-1","conversation_id":"c-1","edit_nonce":"0123456789abcdef0123456789abcdef",` +
	`"encrypted_content":"AAAA","encryption_version":4,"edited_at":"2026-09-24T12:00:00.000Z",` +
	`"sender_device_id":"ios-b","base_seq":7,` +
	`"metadata":"{\"mentioned_user_ids\":[\"alice\",\"ghost\"],\"reply_preview\":{\"id\":\"m-0\"}}"}`

func TestEdit_mentionsAreCutBeforeTheRowIsWritten(t *testing.T) {
	script(oh.NoRecord, standingDevice, `{"results":[{"rows":[{"user_id":"alice"}],"error":""}]}`, entitled)

	out := oh.RunMain(t, main, editMentioning)

	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the edit lands, never refused for a mention; got %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE messages")
	// MUTATION: the sender's list written as sent — a hidden member's pill,
	// badge and forced push come back with an edit.
	if got := oh.ArgsOf(ops, "UPDATE messages"); !strings.Contains(got, `{"mentioned_user_ids":["alice"],"reply_preview":{"id":"m-0"}}`) ||
		strings.Contains(got, "ghost") {
		t.Fatalf("the row keeps the mentionable and every other key; got %s", got)
	}
	// The event is the row as this commit wrote it.
	if ev := oh.SQLOf(ops, "INSERT INTO events"); !strings.Contains(ev, "FROM messages m WHERE m.message_id = ?") {
		t.Fatalf("the event is built from the row; got %s", ev)
	}
}

func TestEdit_aMentionReadThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	script(oh.NoRecord, standingDevice, `{"results":[{"rows":[],"error":"leader unavailable"}]}`, entitled)

	out := oh.RunMain(t, main, editMentioning)

	// MUTATION: a failed read taken for "everyone can be mentioned".
	if !strings.Contains(out, `"STORAGE_ERROR"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("refused retryably; got %s", out)
	}
	wroteNothing(t)
}

func TestEdit_anEditThatLeavesTheMetadataReadsNoMentions(t *testing.T) {
	edits()
	oh.RunMain(t, main, edit)
	for _, raw := range oh.Host.TxOps {
		if strings.Contains(raw, "FROM json_each(?) j") {
			t.Fatalf("no metadata, no read: %s", raw)
		}
	}
}
