//go:build !wasip1

// The silent push of a low one-time prekey pool: it shows nothing,
// it goes to the device whose pool it is and to no other (that
// device's own push topic — iOS a silent push, Android a wake envelope the ntfy
// subscriber never renders), and it names that device and no account.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// The wake as prekeys-fetch owes it (WrapEvent, the publisher's bytes), as the
// gateway delivers it to the trigger's function (this test used to hand
// the function the publish itself, a shape the gateway never sends, and passed
// while no wake was ever pushed).
func wakeFor(userID, deviceID string) string {
	return oh.GatewayDelivery(oh.PrekeysLowTopic, oh.WrapEvent(oh.PrekeysLowTopic, map[string]interface{}{
		"topic": oh.PrekeysLowTopic, "seq": 0, "type": oh.PrekeysLowEvent,
		"ids": map[string]string{"user_id": userID, "device_id": deviceID},
	}))
}

// scriptDevice makes d1, the device whose pool is low, a standing device of u1
// with its own topic on `provider`, and gives the read any other device it
// asks for as well — so a read that does not name d1 wakes them all.
func scriptDevice(provider string) {
	oh.ResetHost()
	oh.Host.PushDevicesOf = func(userID, deviceID string) []oh.PushDevice {
		d1 := oh.PushDevice{UserID: userID, TopicID: oh.TestTopicOf(userID, "d1"), Provider: provider, Tag: oh.TestTagOf(userID, "d1")}
		other := oh.PushDevice{UserID: userID, TopicID: oh.TestTopicOf(userID, "d2"), Provider: provider, Tag: oh.TestTagOf(userID, "d2")}
		switch deviceID {
		case "d1":
			return []oh.PushDevice{d1}
		case "":
			return []oh.PushDevice{d1, other}
		}
		return nil
	}
}

// sentMessage is the one message sent to `provider`: there is exactly one, to
// d1's own topic.
func sentMessage(t *testing.T, provider string) map[string]interface{} {
	t.Helper()
	var found []map[string]interface{}
	for _, p := range oh.Host.Pushes {
		var msg map[string]interface{}
		if err := json.Unmarshal([]byte(p.Message), &msg); err != nil {
			t.Fatal(err)
		}
		if msg["target_provider"] == provider {
			if p.UserID != "topic:"+oh.TestTopicOf("u1", "d1") {
				t.Fatalf("the push is d1's alone; got %q", p.UserID)
			}
			found = append(found, msg)
		}
	}
	if len(found) != 1 {
		t.Fatalf("exactly one push goes to %s; got %d of %d", provider, len(found), len(oh.Host.Pushes))
	}
	return found[0]
}

func TestWake_isASilentPushThatShowsNothing(t *testing.T) {
	scriptDevice("apns")
	out := oh.RunMain(t, main, wakeFor("u1", "d1"))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want an ack, got %s", out)
	}
	msg := sentMessage(t, "apns")
	// MUTATION: any of these set — a banner, a sound or a badge change on a
	// phone for a pool count nobody should be told about.
	for _, visible := range []string{"title", "body", "sound", "badge"} {
		if _, has := msg[visible]; has {
			t.Fatalf("a silent wake carries no %q; got %v", visible, msg)
		}
	}
	data, _ := msg["data"].(map[string]interface{})
	// MUTATION: without the marker the gateway refuses the push as empty (or
	// Apple drops it): nothing wakes the app.
	if data["content_available"] != true {
		t.Fatalf("content_available is what makes it a wake; got %v", data)
	}
	if data["type"] != oh.PrekeysLowPushType || data["deviceId"] != "d1" || data["t"] != oh.TestTagOf("u1", "d1") {
		t.Fatalf("the data names the wake, the device it is for and its tag; got %v", data)
	}
	if _, has := data["recipientUserId"]; has {
		t.Fatalf("no account in a wake: %v", data)
	}
	if msg["priority"] != "normal" {
		t.Fatalf("Apple takes a background push at priority 5 only; got %v", msg["priority"])
	}
}

// The wake reaches the device whose pool is low and no other: the
// read names it, and one push goes, on the leg of that device's provider.
func TestWake_wakesTheDeviceWhosePoolIsLowAlone(t *testing.T) {
	for _, provider := range []string{"apns", "ntfy", "fcm"} {
		scriptDevice(provider)
		oh.RunMain(t, main, wakeFor("u1", "d1"))
		// MUTATION: the device not named in the read — every device of the account
		// is woken for one device's pool; or a leg of another provider sent to the
		// topic — a body the subscriber does not know.
		if len(oh.Host.Pushes) != 1 {
			t.Fatalf("%s: one push, to d1; got %d", provider, len(oh.Host.Pushes))
		}
		sentMessage(t, provider)
	}
}

func TestWake_theAndroidLegIsAWakeThatShowsNothing(t *testing.T) {
	scriptDevice("ntfy")
	oh.RunMain(t, main, wakeFor("u1", "d1"))
	msg := sentMessage(t, "ntfy")
	// MUTATION: a title, a sound or a badge on it — the ntfy provider would
	// carry them to the subscriber, which is the one place a person could see
	// this wake.
	for _, visible := range []string{"title", "sound", "badge", "body"} {
		if _, has := msg[visible]; has {
			t.Fatalf("the Android wake carries no %q; got %v", visible, msg)
		}
	}
	// The body is empty so the provider posts the Data as the body: ntfy drops
	// the X-Data header it would otherwise put it in.
	env, _ := msg["data"].(map[string]interface{})
	// MUTATION: another kind or type — NtfyForegroundService does not know it and
	// renders the body as a notification.
	if env["kind"] != oh.WakeKindNtfy || env["type"] != oh.PrekeysLowPushType {
		t.Fatalf("the data is a wake of the low-pool type; got %v", env)
	}
	if env["t"] != oh.TestTagOf("u1", "d1") || env["deviceId"] != "d1" {
		t.Fatalf("the data names the device by its tag and its own id; got %v", env)
	}
	if msg["priority"] != "normal" {
		t.Fatalf("it is not an alert; got priority %v", msg["priority"])
	}
}

func TestWake_everyPushIsContentFree(t *testing.T) {
	scriptDevice("fcm")
	oh.RunMain(t, main, wakeFor("u1", "d1"))
	if n := oh.AssertPushesContentFree(t, `"u1"`); n != 1 {
		t.Fatalf("one message; got %d", n)
	}
}

func TestWake_aWakeOfAnotherKindSendsNothing(t *testing.T) {
	oh.ResetHost()
	body := oh.GatewayDelivery(oh.PrekeysLowTopic, oh.WrapEvent(oh.PrekeysLowTopic, map[string]interface{}{
		"topic": oh.PrekeysLowTopic, "type": "something.else",
		"ids": map[string]string{"user_id": "u1", "device_id": "d1"},
	}))
	out := oh.RunMain(t, main, body)
	if !strings.Contains(out, "wrong_event_type") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("nothing is sent for another event; got %s, %d pushes", out, len(oh.Host.Pushes))
	}
}

func TestWake_withoutADeviceSendsNothingAndSaysSo(t *testing.T) {
	oh.ResetHost()
	out := oh.RunMain(t, main, wakeFor("u1", ""))
	if !strings.Contains(out, "missing_ids") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("a wake that names no device is not sent; got %s", out)
	}
}

func TestWake_aPushNobodyTookIsReportedAsSuch(t *testing.T) {
	scriptDevice("apns")
	oh.Host.PushResults = []string{`{"ok":false,"devices_attempted":1,"devices_succeeded":0,"results":[` +
		`{"provider":"apns","success":false,"http_status":410,"reason":"Unregistered"}]}`}
	out := oh.RunMain(t, main, wakeFor("u1", "d1"))
	// Two facts: it was attempted, and nobody took it.
	if !strings.Contains(out, `"attempted":1`) || !strings.Contains(out, `"succeeded":0`) {
		t.Fatalf("the ack tells attempted and succeeded apart; got %s", out)
	}
}

// A device that named no topic (or does not stand) is not woken, and that is
// said, never a push to anyone else.
func TestWake_aDeviceWithNoTopicIsSaid(t *testing.T) {
	scriptDevice("apns")
	out := oh.RunMain(t, main, wakeFor("u1", "d3"))
	if len(oh.Host.Pushes) != 0 || !strings.Contains(out, `"attempted":0`) ||
		!strings.Contains(strings.Join(oh.Host.Logs, "\n"), "no_topic") {
		t.Fatalf("no push, said by name: %s %v", out, oh.Host.Logs)
	}
}

// A delivery of any shape but the gateway's is refused by name, nothing is sent,
// and the log names the refusal without the content.
func TestWake_aDeliveryOfAnotherShapeIsRefusedByName(t *testing.T) {
	published := oh.WrapEvent(oh.PrekeysLowTopic, map[string]interface{}{
		"topic": oh.PrekeysLowTopic, "seq": 0, "type": oh.PrekeysLowEvent,
		"ids": map[string]string{"user_id": "u-secret", "device_id": "d1"},
	})
	oh.ResetHost()
	out := oh.RunMain(t, main, string(published)) // the publish itself, undelivered
	if !strings.Contains(out, "invalid_payload") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("the undelivered publish sends nothing; got %s, %d pushes", out, len(oh.Host.Pushes))
	}
	logged := strings.Join(oh.Host.Logs, "\n")
	if !strings.Contains(logged, "trigger delivery refused: refused="+oh.TriggerNotAnEvent) || strings.Contains(logged, "u-secret") {
		t.Fatalf("the refusal is named and carries no content; got %q", logged)
	}
}
