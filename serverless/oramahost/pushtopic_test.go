//go:build !wasip1

// A push to one device's topic: the
// one leg of the topic's provider, carrying the device's tag and no account.
package oramahost

import (
	"encoding/json"
	"strings"
	"testing"
)

var testTopic = strings.Repeat("ab", 32)

func sentTopicWake(t *testing.T) (target string, msg map[string]interface{}) {
	t.Helper()
	if len(Host.Pushes) != 1 {
		t.Fatalf("one send, to the topic: %+v", Host.Pushes)
	}
	if err := json.Unmarshal([]byte(Host.Pushes[0].Message), &msg); err != nil {
		t.Fatal(err)
	}
	return Host.Pushes[0].UserID, msg
}

func TestSendTopicWake_sendsTheProvidersOneLegToTheTopic(t *testing.T) {
	for _, provider := range []string{PushProviderAPNs, PushProviderFCM, PushProviderNtfy} {
		ResetHost()
		out, err := SendTopicWake("test", testTopic, provider, Wake{Type: WakeDeposit, Tag: TestPushTag}, WakeOpts{})
		if err != nil || out.Attempted != 1 || out.Succeeded != 1 || out.TransportErrors != 0 {
			t.Fatalf("%s: %+v %v", provider, out, err)
		}
		target, msg := sentTopicWake(t)
		// MUTATION: every leg sent to the topic (a topic is one token: the
		// others land on the wrong provider), or the leg sent to the account.
		if target != "topic:"+testTopic || msg["target_provider"] != provider {
			t.Fatalf("%s: sent to %s as %v", provider, target, msg["target_provider"])
		}
		if n := AssertPushesContentFree(t); n != 1 {
			t.Fatalf("%s: judged %d", provider, n)
		}
		data, _ := msg["data"].(map[string]interface{})
		if provider == PushProviderFCM {
			data = asSentText(t, data[WakeKeyFCM])
		}
		// MUTATION: the account put back in the wake — Apple and Google learn
		// whose mailbox it is.
		if data[WakeKeyTag] != TestPushTag || data["recipientUserId"] != nil {
			t.Fatalf("%s: the wake carries the tag and no account: %v", provider, data)
		}
	}
}

func TestSendTopicWake_aBackgroundDepositKeepsItsLegShape(t *testing.T) {
	ResetHost()
	if _, err := SendTopicWake("test", testTopic, PushProviderAPNs, Wake{Type: WakeDeposit, Tag: TestPushTag},
		WakeOpts{Background: true}); err != nil {
		t.Fatal(err)
	}
	_, msg := sentTopicWake(t)
	data, _ := msg["data"].(map[string]interface{})
	if data[WakeKeyContentAvailable] != true || msg["body"] != nil {
		t.Fatalf("the quiet wake is the silent APNs leg: %v", msg)
	}
}

func TestSendTopicWake_refusesWhatCannotBeSent(t *testing.T) {
	for name, c := range map[string]struct {
		topic, provider string
		w               Wake
	}{
		// MUTATION: a wake sent with no device tag — the phone cannot map it.
		"an alert with no tag":  {testTopic, PushProviderAPNs, Wake{Type: WakeSecurityAlert}},
		"a malformed topic":     {strings.Repeat("AB", 32), PushProviderAPNs, Wake{Type: WakeDeposit, Tag: TestPushTag}},
		"a short topic":         {testTopic[:62], PushProviderAPNs, Wake{Type: WakeDeposit, Tag: TestPushTag}},
		"no leg for it":         {testTopic, PushProviderAPNsVoIP, Wake{Type: WakeDeposit, Tag: TestPushTag}},
		"a deposit with no tag": {testTopic, PushProviderAPNs, Wake{Type: WakeDeposit}},
	} {
		ResetHost()
		if _, err := SendTopicWake("test", c.topic, c.provider, c.w, WakeOpts{}); err == nil || len(Host.Pushes) != 0 {
			t.Errorf("%s: refused before anything is sent: %v %+v", name, err, Host.Pushes)
		}
	}
}

func TestSendTopicWake_anUnknownTopicIsCountedNotAnError(t *testing.T) {
	ResetHost()
	Host.PushResults = []string{`{"ok":false,"devices_attempted":0,"devices_succeeded":0,` +
		`"results":[{"reason":"TopicNotFound","message":"push topic not found","unregistered":true}]}`}
	out, err := SendTopicWake("test", testTopic, PushProviderNtfy, Wake{Type: WakeDeposit, Tag: TestPushTag}, WakeOpts{})
	if err != nil || out.TopicLapsed != 1 || out.TransportErrors != 0 || out.Attempted != 0 {
		t.Fatalf("a lapsed topic is a count: %+v %v", out, err)
	}
}

func TestSendTopicWake_aTransportFailureIsCountedAndLogsNoId(t *testing.T) {
	ResetHost()
	Host.PushResults = []string{"not json"}
	out, err := SendTopicWake("test", testTopic, PushProviderFCM, Wake{Type: WakeDeposit, Tag: TestPushTag}, WakeOpts{})
	if err != nil || out.TransportErrors != 1 {
		t.Fatalf("counted, not an error: %+v %v", out, err)
	}
	// MUTATION: the topic or the tag in the log — a device's push address beside
	// a time.
	for _, line := range Host.Logs {
		if strings.Contains(line, testTopic) || strings.Contains(line, TestPushTag) {
			t.Fatalf("the log names the device: %s", line)
		}
	}
}

func TestPushShapes(t *testing.T) {
	if !IsPushTag("0123456789abcdef") || IsPushTag("0123456789abcdeF") || IsPushTag("0123456789abcdef0") {
		t.Fatal("a tag is 16 lowercase hex")
	}
	if !IsPushTopicID(testTopic) || IsPushTopicID(testTopic+"a") || IsPushTopicID(strings.Repeat("g", 64)) {
		t.Fatal("a topic id is 64 lowercase hex")
	}
	for p, ok := range map[string]bool{"apns": true, "fcm": true, "ntfy": true, "apns_voip": false, "": false} {
		if IsPushAlertProvider(p) != ok {
			t.Errorf("%q: %v", p, !ok)
		}
	}
}

// testDevice is a device row of AccountPushDevicesSQL as the mock answers it.
func testDevice(user, provider, tag string) string {
	return `{"user_id":"` + user + `","push_topic_id":"` + testTopic + `","push_provider":"` + provider + `","push_tag":"` + tag + `"}`
}

// An account wake goes to each of the account's standing devices
// that named a topic, one push_send_topic each, the tag of THAT device in it,
// and never the account.
func TestSendAccountWake_oneTopicPushPerDeviceWithItsTag(t *testing.T) {
	ResetHost()
	const tagA, tagB = "aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"
	Host.QueryResults = []string{`{"rows":[` + testDevice("acct-1", "apns", tagA) + `,` + testDevice("acct-1", "ntfy", tagB) + `]}`}
	out, err := SendAccountWake("test", "acct-1", "", Wake{Type: WakeSecurityAlert, Position: 3}, WakeOpts{})
	if err != nil || out.Devices != 2 || out.Succeeded != 2 {
		t.Fatalf("two devices, two pushes: %+v %v", out, err)
	}
	// The read is the one statement, for this account, every device.
	if len(Host.Queries) != 1 || Host.Queries[0].Query != AccountPushDevicesSQL {
		t.Fatalf("the devices are read with AccountPushDevicesSQL: %+v", Host.Queries)
	}
	if a := queryArgs(t, 0); len(a) != 3 || a[0] != `["acct-1"]` || a[1] != "" || a[2] != "" {
		t.Fatalf("args: %v", a)
	}
	if len(Host.Pushes) != 2 {
		t.Fatalf("one push per device: %d", len(Host.Pushes))
	}
	want := []struct{ provider, tag string }{{"apns", tagA}, {"ntfy", tagB}}
	for i, p := range Host.Pushes {
		var msg map[string]interface{}
		if err := json.Unmarshal([]byte(p.Message), &msg); err != nil {
			t.Fatal(err)
		}
		data, _ := msg["data"].(map[string]interface{})
		// MUTATION: one device's tag on another's push, or a push per leg to
		// every device — the phone maps a wake to the wrong account, or gets
		// three.
		if p.UserID != "topic:"+testTopic || msg["target_provider"] != want[i].provider || data[WakeKeyTag] != want[i].tag {
			t.Errorf("push %d: %s %v", i, p.UserID, msg)
		}
		if strings.Contains(p.Message, "acct-1") {
			t.Errorf("push %d names the account: %s", i, p.Message)
		}
	}
	if n := AssertPushesContentFree(t, "acct-1"); n != 2 {
		t.Fatalf("judged %d", n)
	}
}

func TestSendAccountWake_aDeviceNamedReadsThatDeviceOnly(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`{"rows":[]}`}
	out, err := SendAccountWake("test", "acct-1", "dev-9", Wake{Type: WakePrekeysLow, DeviceID: "dev-9"}, WakeOpts{})
	if err != nil || out.Devices != 0 || len(Host.Pushes) != 0 {
		t.Fatalf("no device, no push, no error: %+v %v", out, err)
	}
	// MUTATION: the device filter dropped — every device of the account is woken
	// for one device's pool.
	if a := queryArgs(t, 0); len(a) != 3 || a[1] != "dev-9" || a[2] != "dev-9" {
		t.Fatalf("the device is named: %v", a)
	}
	if out.Fanout() != FanoutNotDelivered {
		t.Fatalf("no device is not delivered, never a transport failure: %v", out.Fanout())
	}
}

func TestSendAccountWake_aFailedReadIsAnErrorNeverNoDevices(t *testing.T) {
	ResetHost()
	Host.QueryResults = nil // the read fails (an exhausted script is a failed host call)
	// MUTATION: a failed read taken for "no device" — the claim stays and the
	// wake is lost for good, where a redelivery would have sent it.
	if _, err := SendAccountWake("test", "acct-1", "", Wake{Type: WakeSecurityAlert}, WakeOpts{}); err == nil {
		t.Fatal("a failed read is an error")
	}
	if len(Host.Pushes) != 0 {
		t.Fatal("nothing is sent")
	}
}

func TestSendDeviceWakes_aRowThatCannotBeSentIsSkippedNotTheRest(t *testing.T) {
	ResetHost()
	devices := []PushDevice{
		{UserID: "u", TopicID: testTopic, Provider: PushProviderAPNsVoIP, Tag: TestPushTag},
		{UserID: "u", TopicID: testTopic, Provider: PushProviderFCM, Tag: "NOT-A-TAG"},
		{UserID: "u", TopicID: testTopic, Provider: PushProviderFCM, Tag: TestPushTag},
	}
	out, err := SendDeviceWakes("test", devices, Wake{Type: WakeGroupInvite, Position: 3}, WakeOpts{})
	if err != nil || out.Devices != 1 || len(Host.Pushes) != 1 {
		t.Fatalf("the sendable device is pushed: %+v %v %d", out, err, len(Host.Pushes))
	}
	// And when none could be built, the error comes back.
	ResetHost()
	if _, err := SendDeviceWakes("test", devices[1:2], Wake{Type: WakeGroupInvite, Position: 3}, WakeOpts{}); err == nil {
		t.Fatal("no device built: an error")
	}
}

func TestWakeOutcome_fanout(t *testing.T) {
	for want, o := range map[FanoutSent]WakeOutcome{
		FanoutPushed:          {Succeeded: 1, TransportErrors: 1},
		FanoutTransportFailed: {TransportErrors: 1},
		FanoutNotDelivered:    {Devices: 2, Attempted: 2},
	} {
		if got := o.Fanout(); got != want {
			t.Errorf("%+v: %v, want %v", o, got, want)
		}
	}
}

// queryArgs is the args of the i-th query, decoded.
func queryArgs(t *testing.T, i int) []interface{} {
	t.Helper()
	var a []interface{}
	if err := json.Unmarshal([]byte(Host.Queries[i].Args), &a); err != nil {
		t.Fatalf("query %d args: %v", i, err)
	}
	return a
}
