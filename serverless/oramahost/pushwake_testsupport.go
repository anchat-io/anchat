//go:build !wasip1

package oramahost

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

// The allowlists a push is held to. They are written out here,
// apart from the builder, so that a key or a placeholder added to pushwake.go
// is a deliberate edit of this contract too, not a pass by construction.
var (
	allowedPushBodies = map[string]bool{
		"": true, "New message": true, "Message request": true, "Group invitation": true,
		"Join request": true, "Space started": true,
		"Subscription update": true, "Security alert": true, "Messages are waiting": true, "Reports to review": true,
	}
	// pushKeys is the per-type contract: the keys a wake of the type MUST carry,
	// and those it MAY. Anything else on it, whatever another type carries, fails.
	// The keys common to all (v, type and the device's tag t: commonKeys) and
	// the delivery flags (below) are not repeated.
	pushKeys = map[string]struct{ required, optional []string }{
		// No type carries an id. Where the device needs to know what
		// a wake is about it carries `p`, a position on the recipient's own topic.
		WakeMessage:        {nil, []string{WakeKeyPosition}},
		WakeMessagePinned:  {nil, []string{WakeKeyPosition}},
		WakeGroupInvite:    {nil, []string{WakeKeyPosition}},
		WakeJoinRequest:    {nil, nil},
		WakeSpaceStarted:   {nil, []string{WakeKeyPosition}},
		WakeBadgeSync:      {[]string{WakeKeyPosition}, nil},
		WakePrekeysLow:     {[]string{"deviceId"}, nil},
		WakeSubscription:   {[]string{"event", "tier"}, nil},
		WakeSecurityAlert:  {nil, []string{WakeKeyPosition}},
		WakeDeposit:        {nil, []string{WakeKeyBackground}},
		WakeRing:           {[]string{WakeKeyRing, WakeKeyRingSecond}, nil},
		WakeRingEnd:        {[]string{WakeKeyRing, WakeKeyRingSecond}, nil},
		WakeMailboxFilling: {nil, nil},
		WakeReportsPending: {nil, nil},
	}
	// The delivery flags of each provider's leg.
	legFlags = map[string][]string{
		"ntfy":      {"kind", "silent"},
		"fcm":       {"kind", "silent"},
		"apns":      {"mutable_content", "content_available"},
		"apns_voip": {"_apns_push_type"},
	}
)

// commonKeys is the keys every wake carries: `v`, `type`, and its one address,
// the device's tag `t` (every wake is a topic wake). An
// account's id is no key of any wake.
var commonKeys = []string{"v", "type", WakeKeyTag}

// TestPushTag is a tag of the right shape (IsPushTag) for a topic wake in a test.
const TestPushTag = "0123456789abcdef"

// Addressed is w addressed to a device: its tag TestPushTag.
func Addressed(w Wake) Wake {
	w.Tag = TestPushTag
	return w
}

func contains(list []string, k string) bool {
	for _, x := range list {
		if x == k {
			return true
		}
	}
	return false
}

// checkPushKeys holds one message's Data to the contract of its type.
func checkPushKeys(t testing.TB, i int, provider string, data map[string]interface{}) {
	t.Helper()
	typ, _ := data["type"].(string)
	spec, known := pushKeys[typ]
	if !known {
		t.Errorf("push %d to %s: type %q is not in the contract", i, provider, typ)
		return
	}
	common := commonKeys
	for k := range data {
		if !contains(common, k) && !contains(spec.required, k) && !contains(spec.optional, k) &&
			!contains(legFlags[provider], k) {
			t.Errorf("push %d to %s: data key %q is not in the contract of %s", i, provider, k, typ)
		}
	}
	for _, k := range append(append([]string{}, common...), spec.required...) {
		if _, has := data[k]; !has {
			t.Errorf("push %d to %s: %s lacks its key %q", i, provider, typ, k)
		}
	}
}

// AssertPushesContentFree fails the test on any push the mock host recorded
// that is not a content-free wake: a title other than "AnChat", a body other
// than a placeholder (an ntfy body must be empty, the provider posts the Data),
// a Data key outside the contract of its wake type (or a required one missing), or any `forbidden` text (a name, a group
// name, a message the fixtures planted) anywhere in the message. It returns the
// number of pushes it judged, so a test that expects a push cannot pass on none.
func AssertPushesContentFree(t testing.TB, forbidden ...string) int {
	t.Helper()
	for i, p := range Host.Pushes {
		var msg struct {
			Title    string                 `json:"title"`
			Body     string                 `json:"body"`
			Provider string                 `json:"target_provider"`
			Data     map[string]interface{} `json:"data"`
		}
		if err := json.Unmarshal([]byte(p.Message), &msg); err != nil {
			t.Fatalf("push %d is not JSON: %v", i, err)
		}
		if msg.Title != "" && msg.Title != WakeTitle {
			t.Errorf("push %d to %s: title %q, only %q is allowed", i, msg.Provider, msg.Title, WakeTitle)
		}
		if !allowedPushBodies[msg.Body] {
			t.Errorf("push %d to %s: body %q is not a placeholder", i, msg.Provider, msg.Body)
		}
		if msg.Provider == "ntfy" && msg.Body != "" {
			t.Errorf("push %d: an ntfy body is empty, the provider posts the Data; got %q", i, msg.Body)
		}
		if msg.Provider == "fcm" {
			// The FCM leg carries the wake as one text; what is judged below is
			// the wake inside it, held to the same contract as an ntfy body.
			msg.Data = fcmWakeOf(t, i, msg.Title, msg.Body, msg.Data)
		}
		if msg.Data["v"] != float64(WakeVersion) {
			t.Errorf("push %d to %s: data.v must be %d: %v", i, msg.Provider, WakeVersion, msg.Data)
		}
		checkPushKeys(t, i, msg.Provider, msg.Data)
		for _, f := range forbidden {
			if f != "" && strings.Contains(p.Message, f) {
				t.Errorf("push %d to %s carries %q: %s", i, msg.Provider, f, p.Message)
			}
		}
	}
	return len(Host.Pushes)
}

// fcmWakeOf holds an FCM leg to its shape and returns the wake it carries: no
// title and no body (FCM delivers data only), and `wake`, a string holding one
// JSON object, as the only Data key. Anything beside it would reach the phone as
// loose text the device never reads.
func fcmWakeOf(t testing.TB, i int, title, body string, data map[string]interface{}) map[string]interface{} {
	t.Helper()
	if title != "" || body != "" {
		t.Errorf("push %d to fcm: title %q body %q, an FCM leg has neither", i, title, body)
	}
	for k := range data {
		if k != WakeKeyFCM {
			t.Errorf("push %d to fcm: data key %q beside %q", i, k, WakeKeyFCM)
		}
	}
	text, isString := data[WakeKeyFCM].(string)
	if !isString {
		t.Errorf("push %d to fcm: data.%s must be a string: %v", i, WakeKeyFCM, data)
		return nil
	}
	var wake map[string]interface{}
	if err := json.Unmarshal([]byte(text), &wake); err != nil {
		t.Errorf("push %d to fcm: data.%s is not a JSON object: %v", i, WakeKeyFCM, err)
		return nil
	}
	return wake
}

// PushesTo is every push the mock host recorded for `provider`, decoded.
func PushesTo(t *testing.T, provider string) []map[string]interface{} {
	t.Helper()
	var out []map[string]interface{}
	for _, p := range Host.Pushes {
		var msg map[string]interface{}
		if err := json.Unmarshal([]byte(p.Message), &msg); err != nil {
			t.Fatalf("push is not JSON: %v", err)
		}
		if msg["target_provider"] == provider {
			out = append(out, msg)
		}
	}
	return out
}

// TestTopicOf is the topic id the scripted devices of ScriptDevices give an
// account's device of a provider: derived, so a test maps a push back to whom
// it went to (PushOwner).
func TestTopicOf(userID, provider string) string {
	sum := sha256.Sum256([]byte(userID + "/" + provider))
	return hex.EncodeToString(sum[:])
}

// TestTagOf is the tag the scripted device of an account and a provider has.
func TestTagOf(userID, provider string) string { return TestTopicOf(userID, provider)[:16] }

// ScriptDevices makes every account the host is asked about have one standing
// device per provider named (the devices an account wake goes to),
// each with its own topic and tag (TestTopicOf, TestTagOf). A device the read
// names is answered only if it is "" or the account's provider device id
// "<provider>-device".
func ScriptDevices(providers ...string) {
	owners := map[string]string{}
	Host.PushDevicesOf = func(userID, deviceID string) []PushDevice {
		var out []PushDevice
		for _, p := range providers {
			if deviceID != "" && deviceID != p+"-device" {
				continue
			}
			topic := TestTopicOf(userID, p)
			owners["topic:"+topic] = userID
			out = append(out, PushDevice{UserID: userID, TopicID: topic, Provider: p, Tag: TestTagOf(userID, p)})
		}
		return out
	}
	pushOwners = owners
	// Every account's own feed holds the event a wake is about, each at its own
	// position: no two accounts share one.
	Host.FeedPositionsOf = TestPositionOf
}

// TestPositionOf is the position the scripted feed of an account holds the
// event at (ScriptDevices): a number of the account's own, so two recipients'
// wakes never carry the same one by accident of the fixture.
func TestPositionOf(userID string) int64 {
	sum := sha256.Sum256([]byte("position/" + userID))
	return 1 + int64(sum[0])<<8 + int64(sum[1])
}

var pushOwners map[string]string

// PushOwner is the account a recorded push went to, through the scripted
// devices of ScriptDevices; "" for a topic it did not hand out.
func PushOwner(p PushCall) string { return pushOwners[p.UserID] }
