//go:build !wasip1

// cursor-badge-sync tells a user's other devices which chat was read. It is a
// silent wake to each of the user's standing devices: nothing on screen, the
// device named by its tag `t` and the account by nothing, the read
// by its position `p` on the reader's own feed (never the chat's id),
// no count, and the Android leg a `kind:"wake"` so the service never renders it
// as text.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// The publisher's bytes, and the gateway's delivery of them.
const cursorWakePublished = `{"kind":"event","topic":"badges:cursor-advanced","data":{"topic":"badges:cursor-advanced","seq":8,` +
	`"type":"receipt.cursor.advanced","ids":{"user_id":"bob","conversation_id":"c1"}}}`

var cursorWake = oh.GatewayDelivery("badges:cursor-advanced", []byte(cursorWakePublished))

func TestBadgeSync_isASilentWakeNamingTheReadByItsPosition(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns", "ntfy", "fcm")
	oh.RunMain(t, main, cursorWake)
	// MUTATION: the server's unread count read again — a query the mock was given
	// no answer for. The function reads the read's position and the devices.
	if len(oh.Host.Queries) != 2 || oh.Host.Queries[0].Query != oh.FeedPositionsSQL ||
		oh.Host.Queries[1].Query != oh.AccountPushDevicesSQL {
		t.Fatalf("no count is read, only the position and the devices: %v", oh.Host.Queries)
	}
	if a := oh.Host.Queries[0].Args; !strings.Contains(a, `"receipt.cursor.advanced"`) || !strings.Contains(a, `"c1"`) ||
		!strings.Contains(a, `"/feed"`) || !strings.Contains(a, `[\"bob\"]`) {
		t.Fatalf("the read's position on bob's own feed: %s", a)
	}
	if n := oh.AssertPushesContentFree(t, `"bob"`, `"c1"`); n != 3 {
		t.Fatalf("one push to each of bob's apns, ntfy and fcm devices; got %d", n)
	}
	apns := oh.PushesTo(t, "apns")[0]
	// MUTATION: a title, body, sound or badge — a read on one phone makes the
	// other buzz, or sets its icon to the public groups' count.
	for _, visible := range []string{"title", "body", "sound", "badge"} {
		if _, has := apns[visible]; has {
			t.Fatalf("a badge wake shows nothing; %q in %v", visible, apns)
		}
	}
	d := dataOf(apns)
	// MUTATION: the position left out — the other devices keep the read chat's
	// notifications (or, as before, dismiss every chat's on a count of 0).
	pos := float64(oh.TestPositionOf("bob"))
	if d["content_available"] != true || d["p"] != pos || d["t"] != oh.TestTagOf("bob", "apns") || d["type"] != "badge.sync" {
		t.Fatalf("the silent marker, the read's position and the device's tag; got %v", d)
	}
	if _, has := d["badge"]; has {
		t.Fatalf("no count travels: %v", d)
	}
	ntfy := dataOf(oh.PushesTo(t, "ntfy")[0])
	if ntfy["kind"] != "wake" || ntfy["t"] != oh.TestTagOf("bob", "ntfy") || ntfy["p"] != pos || ntfy["silent"] != true {
		t.Fatalf("Android gets a wake naming the read, never plain text; got %v", ntfy)
	}
}

// A read the reader's feed does not hold in its window is no wake: a badge
// wake naming no read would dismiss nothing.
func TestBadgeSync_noPositionSendsNothing(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns")
	oh.Host.FeedPositionsOf = func(string) int64 { return 0 }
	out := oh.RunMain(t, main, cursorWake)
	if !strings.Contains(out, "no_position") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("nothing to dismiss: %s", out)
	}
}

// A position that could not be read is a retryable failure, never "no read".
func TestBadgeSync_aFailedPositionReadIsRetryable(t *testing.T) {
	oh.ResetHost()
	oh.ScriptDevices("apns")
	oh.Host.FeedPositionsOf = nil
	out := oh.RunMain(t, main, cursorWake)
	if !strings.Contains(out, `"retryable":true`) || len(oh.Host.Pushes) != 0 {
		t.Fatalf("a failed read is retried: %s", out)
	}
}

func TestBadgeSync_aWakeWithoutTheChatPushesNothing(t *testing.T) {
	oh.ResetHost()
	out := oh.RunMain(t, main, strings.Replace(cursorWake, `,"conversation_id":"c1"`, "", 1))
	if !strings.Contains(out, "missing_conversation_id") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("a wake that names no chat dismisses nothing: %s", out)
	}
}

func TestBadgeSync_ignoresOtherWakes(t *testing.T) {
	oh.ResetHost()
	out := oh.RunMain(t, main, strings.Replace(cursorWake, "receipt.cursor.advanced", "message.new", 1))
	if !strings.Contains(out, "wrong_event_type") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("only a cursor advance is pushed: %s", out)
	}
}

func dataOf(m map[string]interface{}) map[string]interface{} {
	return m["data"].(map[string]interface{})
}

// A failed read of the devices is a retryable error, never "nobody
// to wake".
func TestBadgeSync_aFailedDeviceReadIsSaid(t *testing.T) {
	oh.ResetHost()
	oh.Host.FeedPositionsOf = func(string) int64 { return 5 } // the position is read; the devices are not
	out := oh.RunMain(t, main, cursorWake)
	if !strings.Contains(out, `"retryable":true`) || len(oh.Host.Pushes) != 0 {
		t.Fatalf("a failed read is a retryable error: %s", out)
	}
}
