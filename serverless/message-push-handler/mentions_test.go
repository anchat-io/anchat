//go:build !wasip1

// The mentions a message names are the sender's own words, so
// they ring through a conversation's notifications off for a few people at
// most, and a message never makes itself a pin's push. (A mute is the device's
// to apply; the bound holds the server's own gate.)
package main

import (
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// A group of the sender and `n` members who switched its notifications off,
// every one of them mentioned.
func everyoneMentioned(n int) {
	members := []string{member("alice")}
	ids := []string{}
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("u%d", i)
		members = append(members, `{"user_id":"`+id+`","notify":0}`)
		ids = append(ids, `\"`+id+`\"`)
	}
	meta := `"{\"mentioned_user_ids\":[` + strings.Join(ids, ",") + `]}"`
	script(scriptedEnrichment("GROUP", "["+strings.Join(members, ",")+"]", meta))
}

// MUTATION: no bound — one message mentioning every member rings every
// silenced phone in the group (the old code woke all of them).
func TestWake_aMessageMentioningACrowdRingsNoSilencedPhone(t *testing.T) {
	everyoneMentioned(MaxMentionsThatRing + 1)

	out := oh.RunMain(t, main, wakeOf(plainWake))

	if !strings.Contains(out, "no_recipients_after_filter") {
		t.Fatalf("past the bound, a mention rings through nothing: %s", out)
	}
}

func TestWake_aFewMentionsStillRingThroughNotificationsOff(t *testing.T) {
	everyoneMentioned(MaxMentionsThatRing)

	out := oh.RunMain(t, main, wakeOf(plainWake))

	if !strings.Contains(out, fmt.Sprintf(`"pushed":%d`, MaxMentionsThatRing)) {
		t.Fatalf("up to the bound, each mentioned member rings: %s", out)
	}
}

// MUTATION: the pin read from the message's metadata — a client message that
// calls itself a pin notice is pushed as a pin (old code).
func TestWake_aMessageNeverMakesItselfAPin(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]",
		`"{\"kind\":\"message_pinned\"}"`))

	oh.RunMain(t, main, wakeOf(plainWake))

	if d := apnsData(t, 0); d["type"] != "message.new" {
		t.Fatalf("a message is a message's push, whatever its metadata says; got %v", d)
	}
}
