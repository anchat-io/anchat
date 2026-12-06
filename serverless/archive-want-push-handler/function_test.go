//go:build !wasip1

// The silent wake of a holder account for a want: it shows nothing, it goes
// to every standing device of the holder, and it names nothing but each device's own tag.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// The wake as archivekey-want owes it, as the gateway delivers it to the trigger's function.
func wakeFor(holder string) string {
	return oh.GatewayDelivery(oh.ArchiveWantedTopic, oh.WrapEvent(oh.ArchiveWantedTopic, map[string]interface{}{
		"topic": oh.ArchiveWantedTopic, "seq": 0, "type": oh.ArchiveWantedEvent,
		"ids": map[string]string{"user_id": holder},
	}))
}

// The holder u1 has two standing devices with topics on `provider`.
func scriptHolder(provider string) {
	oh.ResetHost()
	oh.Host.PushDevicesOf = func(userID, deviceID string) []oh.PushDevice {
		if userID != "u1" || deviceID != "" {
			return nil
		}
		return []oh.PushDevice{
			{UserID: userID, TopicID: oh.TestTopicOf(userID, "d1"), Provider: provider, Tag: oh.TestTagOf(userID, "d1")},
			{UserID: userID, TopicID: oh.TestTopicOf(userID, "d2"), Provider: provider, Tag: oh.TestTagOf(userID, "d2")},
		}
	}
}

func messages(t *testing.T, provider string) []map[string]interface{} {
	t.Helper()
	var found []map[string]interface{}
	for _, p := range oh.Host.Pushes {
		var msg map[string]interface{}
		if err := json.Unmarshal([]byte(p.Message), &msg); err != nil {
			t.Fatal(err)
		}
		if msg["target_provider"] == provider {
			found = append(found, msg)
		}
	}
	return found
}

func TestBug1551_aSilentWakeToEveryStandingDeviceOfTheHolder(t *testing.T) {
	scriptHolder("apns")

	out := oh.RunMain(t, main, wakeFor("u1"))

	// MUTATION: one device only — the device that holds the key may be the other one.
	sent := messages(t, "apns")
	if len(sent) != 2 || !strings.Contains(out, `"devices":2`) {
		t.Fatalf("every standing device of the holder; got %d (%s)", len(sent), out)
	}
	for _, msg := range sent {
		data, _ := msg["data"].(map[string]interface{})
		// MUTATION: an alert — a banner about keys is nothing to show a person.
		if data["content_available"] != true || msg["title"] != nil && msg["title"] != "" {
			t.Fatalf("silent: content-available, no title; got %v", msg)
		}
		// `{v, type, t}` and the silent marker: no conversation, no key, no asker.
		for k := range data {
			switch k {
			case "v", "type", "t", "content_available":
			default:
				t.Fatalf("the wake carries %q: it names nothing but the device's tag; got %v", k, data)
			}
		}
		if data["type"] != oh.WakeArchiveWants {
			t.Fatalf("type %q; got %v", oh.WakeArchiveWants, data["type"])
		}
	}
}

func TestBug1551_theAndroidWakeIsAWakeItNeverShows(t *testing.T) {
	scriptHolder("ntfy")

	oh.RunMain(t, main, wakeFor("u1"))

	sent := messages(t, "ntfy")
	if len(sent) != 2 {
		t.Fatalf("both devices; got %d", len(sent))
	}
	data, _ := sent[0]["data"].(map[string]interface{})
	if data["kind"] != oh.WakeKindNtfy || data["silent"] != true || sent[0]["body"] != nil && sent[0]["body"] != "" {
		t.Fatalf("a silent wake with an empty body; got %v", sent[0])
	}
}

func TestBug1551_anotherEventOrNoHolderSendsNothing(t *testing.T) {
	scriptHolder("apns")
	other := oh.GatewayDelivery(oh.ArchiveWantedTopic, oh.WrapEvent(oh.ArchiveWantedTopic, map[string]interface{}{
		"topic": oh.ArchiveWantedTopic, "seq": 0, "type": "something.else", "ids": map[string]string{"user_id": "u1"},
	}))
	if out := oh.RunMain(t, main, other); !strings.Contains(out, "wrong_event_type") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("another event wakes nobody; got %s", out)
	}
	scriptHolder("apns")
	if out := oh.RunMain(t, main, wakeFor("")); !strings.Contains(out, "missing_ids") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("no holder, no wake; got %s", out)
	}
}
