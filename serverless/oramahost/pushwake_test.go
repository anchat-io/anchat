//go:build !wasip1

package oramahost

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

func TestWakeLegs_everyTypeIsContentFree(t *testing.T) {
	cases := []Wake{
		{Type: WakeMessage, Position: 3},
		{Type: WakeMessage},
		{Type: WakeMessagePinned, Position: 4},
		{Type: WakeGroupInvite, Position: 5},
		{Type: WakeJoinRequest},
		{Type: WakeSpaceStarted, Position: 6},
		{Type: WakeBadgeSync, Position: 7},
		{Type: WakePrekeysLow, DeviceID: "d"},
		{Type: WakeSubscription, SubscriptionEvent: SubscriptionRenewed, Tier: "VIP"},
		{Type: WakeSecurityAlert},
		{Type: WakeSecurityAlert, Position: 8},
		// The filling alert, the common three only.
		{Type: WakeMailboxFilling},
		// A reviewer's wake, the common three only.
		{Type: WakeReportsPending},
		// The deposit wake, the common three only (`t`, not the account).
		{Type: WakeDeposit},
		// A ring and its end, `t` and the seal `r`.
		{Type: WakeRing, Ring: testRingSeal, RingSecond: testRingSecond},
		{Type: WakeRingEnd, Ring: testRingSeal, RingSecond: testRingSecond},
	}
	for _, w := range cases {
		w = Addressed(w)
		ResetHost()
		legs, err := w.Legs(WakeOpts{Quiet: true})
		if err != nil {
			t.Fatalf("%s: %v", w.Type, err)
		}
		for _, l := range legs {
			if _, err := PushSendTopic(testTopic, l); err != nil {
				t.Fatal(err)
			}
		}
		if AssertPushesContentFree(t) != len(legs) || len(legs) == 0 {
			t.Fatalf("%s: legs %d, judged %d", w.Type, len(legs), len(Host.Pushes))
		}
	}
}

func TestWakeLegs_refusesAWakeBuiltWrong(t *testing.T) {
	for name, w := range map[string]Wake{
		"unknown type": {Type: "x", Tag: TestPushTag},
		"no event":     {Type: WakeSubscription, Tag: TestPushTag, Tier: "VIP"},
		// MUTATION: a ring without its seal (the phone rings nameless or
		// not at all), a seal of the wrong length, a seal on another type, or a
		// ring naming the account.
		"a ring with no seal":       {Type: WakeRing, Tag: TestPushTag},
		"a ring end with no seal":   {Type: WakeRingEnd, Tag: TestPushTag},
		"a short seal":              {Type: WakeRing, Tag: TestPushTag, Ring: testRingSeal[:len(testRingSeal)-4], RingSecond: testRingSecond},
		"a seal that is not base64": {Type: WakeRing, Tag: TestPushTag, Ring: "!" + testRingSeal[1:], RingSecond: testRingSecond},
		"a seal on a deposit":       {Type: WakeDeposit, Tag: TestPushTag, Ring: testRingSeal, RingSecond: testRingSecond},
		"a ring with no tag":        {Type: WakeRing, Ring: testRingSeal, RingSecond: testRingSecond},
		// Review #13. MUTATION: a ring without the server's second — the phone
		// cannot bound a replayed ring from the future side.
		"a ring with no second": {Type: WakeRing, Tag: TestPushTag, Ring: testRingSeal},
		"a second on a deposit": {Type: WakeDeposit, Tag: TestPushTag, RingSecond: testRingSecond},
		// MUTATION: a badge.sync without its read — the device has nothing to dismiss
		// (or, as before, dismisses every notification on a count).
		"badge sync without a read": {Type: WakeBadgeSync, Tag: TestPushTag},
		// MUTATION: a position on a type whose topic is shared (a join
		// request rides the group's admins' topic), or on one that names nothing.
		"a join request with a position":    {Type: WakeJoinRequest, Tag: TestPushTag, Position: 4},
		"a deposit with a position":         {Type: WakeDeposit, Tag: TestPushTag, Position: 4},
		"a filling alert with a position":   {Type: WakeMailboxFilling, Tag: TestPushTag, Position: 4},
		"a reviewer's wake with a position": {Type: WakeReportsPending, Tag: TestPushTag, Position: 4},
		"a negative position":               {Type: WakeMessage, Tag: TestPushTag, Position: -1},
		// Every wake names the device's tag (and, having no field for
		// one, no account). MUTATION: a wake without a tag accepted — it reaches
		// a device with nothing to map it by, of whatever type.
		"a deposit with no tag":           {Type: WakeDeposit},
		"a deposit with a malformed tag":  {Type: WakeDeposit, Tag: "0123456789ABCDEF"},
		"a deposit with a short tag":      {Type: WakeDeposit, Tag: "0123456789abcde"},
		"a message with no tag":           {Type: WakeMessage, Position: 3},
		"a security alert with no tag":    {Type: WakeSecurityAlert},
		"an invitation with an upper tag": {Type: WakeGroupInvite, Position: 3, Tag: "0123456789ABCDEF"},
	} {
		if _, err := w.Legs(WakeOpts{}); err == nil {
			t.Errorf("%s: want an error", name)
		}
	}
}

func TestWakeLegs_theLegsHaveTheirContract(t *testing.T) {
	w := Wake{Type: WakeMessage, Tag: TestPushTag, Position: 3}
	legs, _ := w.Legs(WakeOpts{Quiet: true})
	if len(legs) != 3 {
		t.Fatalf("a message wake has an APNs, an ntfy and an FCM leg: %d", len(legs))
	}
	apns, ntfy := legs[0], legs[1]
	// MUTATION: no mutable flag — iOS never runs the extension.
	if apns.TargetProvider != "apns" || apns.Data[WakeKeyMutableContent] != true || apns.Title != WakeTitle || apns.Body != "New message" {
		t.Fatalf("apns leg: %+v", apns)
	}
	if apns.Sound != "" {
		t.Fatalf("a quiet banner has no sound: %+v", apns)
	}
	// MUTATION: no envelope — on Orama 0.4.1+ the wake travels as top-level
	// keys only, the app's tap and the extension read userInfo["body"], find
	// nothing, and a tap on a push goes nowhere.
	if !apns.DataEnvelope {
		t.Fatalf("an APNs alert asks for the data envelope: %+v", apns)
	}
	if ntfy.DataEnvelope || legs[2].DataEnvelope {
		t.Fatalf("the envelope is an APNs alert's alone: ntfy %+v fcm %+v", ntfy, legs[2])
	}
	if ntfy.TargetProvider != "ntfy" || ntfy.Body != "" || ntfy.Data["kind"] != WakeKindNtfy || ntfy.Data["silent"] != true {
		t.Fatalf("ntfy leg: %+v", ntfy)
	}
	if _, has := ntfy.Data[WakeKeyMutableContent]; has {
		t.Fatalf("the extension flag belongs to the APNs leg only")
	}
}

// testRingSecond is a server second for a ring wake in a test.
const testRingSecond = int64(1_790_000_000)

// testRingSeal is a ring seal of the right shape: base64 of RingSealBytes.
var testRingSeal = base64.StdEncoding.EncodeToString(append([]byte{1}, make([]byte, RingSealBytes-1)...))

// A ring is a PushKit push with no text, carrying the
// device's tag and the seal; its end is a background push. Both have an
// Android leg the phone composes from.
func TestWakeLegs_aRingIsPushKitWithNoTextAndItsEndIsBackground(t *testing.T) {
	w := Wake{Type: WakeRing, Tag: TestPushTag, Ring: testRingSeal, RingSecond: testRingSecond}
	legs, err := w.Legs(WakeOpts{})
	if err != nil {
		t.Fatal(err)
	}
	voip := legs[0]
	if voip.TargetProvider != "apns_voip" || voip.Title != "" || voip.Body != "" || voip.Data[WakeKeyVoIPMarker] != "voip" {
		t.Fatalf("voip leg: %+v", voip)
	}
	// MUTATION: the seal or the tag dropped — the phone cannot open the ring.
	if voip.Data[WakeKeyRing] != testRingSeal || voip.Data[WakeKeyTag] != TestPushTag || voip.Data[WakeKeyRingSecond] != testRingSecond {
		t.Fatalf("the ring carries r and t: %v", voip.Data)
	}
	if _, has := voip.Data["recipientUserId"]; has {
		t.Fatalf("a ring names no account: %v", voip.Data)
	}
	ntfy, ok := legTo(t, legs, "ntfy")
	if !ok || ntfy.Priority != PushPriorityHigh || ntfy.Data["silent"] != false {
		t.Fatalf("the Android ring is high and audible: %+v", ntfy)
	}
	end := Wake{Type: WakeRingEnd, Tag: TestPushTag, Ring: testRingSeal, RingSecond: testRingSecond}
	legs, err = end.Legs(WakeOpts{})
	if err != nil {
		t.Fatal(err)
	}
	apns, ok := legTo(t, legs, "apns")
	// MUTATION: the end as a VoIP push — iOS requires every PushKit push to
	// report a call, and the end has none to report.
	if !ok || apns.Data[WakeKeyContentAvailable] != true || apns.Priority != PushPriorityNormal || apns.Title != "" {
		t.Fatalf("the end is a background push on the alert topic: %+v", apns)
	}
	if _, ok := legTo(t, legs, "apns_voip"); ok {
		t.Fatal("the end has no PushKit leg")
	}
	ntfy, ok = legTo(t, legs, "ntfy")
	if !ok || ntfy.Priority != PushPriorityHigh || ntfy.Data["silent"] != true {
		t.Fatalf("the Android end is high and silent: %+v", ntfy)
	}
}

// The largest wake of every type: every counter at its widest (no type carries
// an id).
func largestWakes() []Wake {
	// The widest position a topic's seq reaches (SQLite's INTEGER).
	const maxSeq = int64(^uint64(0) >> 1)
	return []Wake{
		{Type: WakeMessage, Position: maxSeq},
		{Type: WakeMessagePinned, Position: maxSeq},
		{Type: WakeGroupInvite, Position: maxSeq},
		{Type: WakeJoinRequest},
		{Type: WakeSpaceStarted, Position: maxSeq},
		{Type: WakeBadgeSync, Position: maxSeq},
		{Type: WakePrekeysLow, DeviceID: "7c9e6679-7425-40de-944b-e07fc1f90ae7"},
		{Type: WakeSubscription, SubscriptionEvent: SubscriptionPaymentIssue, Tier: "PREMIUM"},
		{Type: WakeSecurityAlert, Position: maxSeq},
		{Type: WakeMailboxFilling},
		{Type: WakeReportsPending},
		{Type: WakeArchiveWants},
		{Type: WakeDeposit},
		{Type: WakeRing, Ring: testRingSeal, RingSecond: testRingSecond},
		{Type: WakeRingEnd, Ring: testRingSeal, RingSecond: testRingSecond},
	}
}

// legTo is the wake's one leg for a provider.
func legTo(t *testing.T, legs []PushMessage, provider string) (PushMessage, bool) {
	t.Helper()
	var found []PushMessage
	for _, l := range legs {
		if l.TargetProvider == provider {
			found = append(found, l)
		}
	}
	if len(found) > 1 {
		t.Fatalf("%d legs to %s", len(found), provider)
	}
	if len(found) == 0 {
		return PushMessage{}, false
	}
	return found[0], true
}

// asSent is a value as it reads after crossing JSON, the way a phone gets it.
func asSent(t *testing.T, v interface{}) map[string]interface{} {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]interface{}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// The Google Play build hands `wake` to the dispatch the ntfy service feeds, so
// what it holds must be what an ntfy body holds, key for key and type for type.
func TestWakeLegs_theFCMLegIsTheNtfyWakeAsOneText(t *testing.T) {
	wakes := largestWakes()
	if len(wakes) != len(wakeSpecs) {
		t.Fatalf("largestWakes names %d types, the table %d: a new type needs a row here", len(wakes), len(wakeSpecs))
	}
	for _, w := range wakes {
		w = Addressed(w)
		opts := []WakeOpts{{}, {Quiet: true}}
		if w.Type == WakeDeposit {
			opts = append(opts, WakeOpts{Background: true})
		}
		for _, o := range opts {
			legs, err := w.Legs(o)
			if err != nil {
				t.Fatalf("%s: %v", w.Type, err)
			}
			ntfy, hasNtfy := legTo(t, legs, "ntfy")
			fcm, hasFCM := legTo(t, legs, "fcm")
			// MUTATION: a second flag for the FCM leg, off for one type — the
			// Google Play phones never hear that type.
			if !hasNtfy || !hasFCM {
				t.Fatalf("%s: ntfy leg %v, fcm leg %v: every type of the table reaches Android on both", w.Type, hasNtfy, hasFCM)
			}
			// MUTATION: the wake's keys spread over the data — the provider sends
			// each as loose text and the device, which reads only `wake`, drops it.
			if len(fcm.Data) != 1 {
				t.Fatalf("%s: the fcm data is the one key %q: %v", w.Type, WakeKeyFCM, fcm.Data)
			}
			text, isString := fcm.Data[WakeKeyFCM].(string)
			if !isString {
				t.Fatalf("%s: data.%s must be a string: %v", w.Type, WakeKeyFCM, fcm.Data)
			}
			var wake map[string]interface{}
			if err := json.Unmarshal([]byte(text), &wake); err != nil {
				t.Fatalf("%s: data.%s is not JSON: %v", w.Type, WakeKeyFCM, err)
			}
			// MUTATION: the fcm leg built from its own w.data(o) — the two drift
			// (drop `silent` or `kind` there and this fails).
			if want := asSent(t, ntfy.Data); !reflect.DeepEqual(wake, want) {
				t.Fatalf("%s: the fcm wake is not the ntfy body:\nfcm  %v\nntfy %v", w.Type, wake, want)
			}
			if wake["kind"] != WakeKindNtfy || wake["type"] != w.Type {
				t.Fatalf("%s: the wake lacks its kind or type: %v", w.Type, wake)
			}
			// MUTATION: a title or a body on the leg — it says something the
			// provider never sends (FCM delivers data only).
			if fcm.Title != "" || fcm.Body != "" || fcm.Sound != "" {
				t.Fatalf("%s: an fcm leg is data only: %+v", w.Type, fcm)
			}
			if fcm.Priority != PushPriorityHigh {
				t.Fatalf("%s: the provider sends every fcm message at high priority; the leg says %q", w.Type, fcm.Priority)
			}
			// MUTATION: the collapse key on the other legs — on APNs it becomes
			// apns-collapse-id and replaces a banner the person has not read.
			for _, l := range legs {
				if (l.MessageID != "") != (l.TargetProvider == "fcm") {
					t.Fatalf("%s: leg %s has message id %q: only the fcm leg collapses", w.Type, l.TargetProvider, l.MessageID)
				}
			}
		}
	}
}

// MUTATION: `android` split in two, or the fcm leg appended outside the
// `android` branch — a type with no Android leg gets one of the two.
func TestWakeLegs_aTypeWithNoAndroidLegHasNeither(t *testing.T) {
	const iosOnly = "test.ios_only"
	wakeSpecs[iosOnly] = wakeSpec{apns: wakeAPNsAlert, placeholder: "New message", channel: "messages"}
	defer delete(wakeSpecs, iosOnly)
	legs, err := Wake{Type: iosOnly, Tag: TestPushTag}.Legs(WakeOpts{})
	if err != nil {
		t.Fatal(err)
	}
	if len(legs) != 1 || legs[0].TargetProvider != "apns" {
		t.Fatalf("want the APNs leg alone: %+v", legs)
	}
}

// FCM keeps at most four distinct collapse keys waiting per device, so wakes
// of one kind share one key, and the key is the TYPE: Google
// sees it, and a key naming a conversation, a Space or a device is the shared
// id the wake no longer carries (the table beside collapseKey).
func TestWakeLegs_theCollapseKeyIsTheWakesType(t *testing.T) {
	for _, c := range []struct {
		w    Wake
		want string
	}{
		// MUTATION: a key per deposit (or none) — a phone off for a day comes back
		// to more than four keys and FCM drops wakes without saying which.
		{Wake{Type: WakeDeposit}, "deposit"},
		// MUTATION: the position in the key — one busy group spends all four.
		{Wake{Type: WakeMessage, Position: 11}, "message.new"},
		{Wake{Type: WakeMessage, Position: 12}, "message.new"},
		// MUTATION: the pin on the message's key — a pin replaces the wake of an
		// unread message on a phone that is off.
		{Wake{Type: WakeMessagePinned, Position: 13}, "message.pinned"},
		{Wake{Type: WakeGroupInvite, Position: 14}, "group_invitation"},
		{Wake{Type: WakeJoinRequest}, "join_request"},
		{Wake{Type: WakeSpaceStarted, Position: 15}, "space_started"},
		{Wake{Type: WakePrekeysLow, DeviceID: "d"}, "prekeys_low"},
		{Wake{Type: WakeBadgeSync, Position: 9}, "badge.sync"},
		{Wake{Type: WakeSubscription, SubscriptionEvent: SubscriptionExpired, Tier: "VIP"}, "subscription"},
		{Wake{Type: WakeSecurityAlert}, "security_alert"},
		{Wake{Type: WakeMailboxFilling}, "mailbox.filling"},
		{Wake{Type: WakeReportsPending}, "reports_pending"},
	} {
		c.w = Addressed(c.w)
		legs, err := c.w.Legs(WakeOpts{})
		if err != nil {
			t.Fatalf("%s: %v", c.w.Type, err)
		}
		fcm, _ := legTo(t, legs, "fcm")
		if fcm.MessageID != c.want {
			t.Errorf("%s: collapse key %q, want %q", c.w.Type, fcm.MessageID, c.want)
		}
	}
	// A wake with no subject id still has a key: an empty one is not collapsed
	// by FCM at all, and every such wake would wait on its own.
	for typ := range wakeSpecs {
		if key := (Wake{Type: typ}).collapseKey(); key == "" {
			t.Errorf("%s: an empty collapse key", typ)
		}
	}
	// And it crosses to the host under the name the host function reads.
	ResetHost()
	legs, _ := Addressed(Wake{Type: WakeDeposit}).Legs(WakeOpts{})
	for _, l := range legs {
		if _, err := PushSendTopic(testTopic, l); err != nil {
			t.Fatal(err)
		}
	}
	sent := PushesTo(t, "fcm")
	// MUTATION: another JSON name (collapse_key, messageId) — the host ignores
	// it and nothing collapses.
	if len(sent) != 1 || sent[0]["message_id"] != "deposit" {
		t.Fatalf("the fcm leg as the host sees it: %v", sent)
	}
	for _, provider := range []string{"apns", "ntfy"} {
		for _, m := range PushesTo(t, provider) {
			if _, has := m["message_id"]; has {
				t.Fatalf("the %s leg carries message_id: %v", provider, m)
			}
		}
	}
}

// What the gateway refuses, read from its source (Orama pkg/push/data.go and
// providers/fcm): FCM data over 4096 bytes, measured as the compact JSON of the
// string map with no HTML escaping; and, for every provider, a Data key named
// one of these or starting with "google" or "gcm".
const (
	fcmMaxDataBytes = 4096
	// Half the limit: a wake is ids, and one that grew past this has grown a
	// field that is not an id.
	fcmDataBudget = fcmMaxDataBytes / 2
)

var gatewayRefusedKeys = []string{"aps", "from", "notification", "message_type", "collapse_key"}

func gatewayRefusesKey(k string) bool {
	lower := strings.ToLower(k)
	return k == "" || contains(gatewayRefusedKeys, k) || strings.HasPrefix(lower, "google") || strings.HasPrefix(lower, "gcm")
}

func TestWakeLegs_theLargestWakeFitsFCMAndNoKeyIsRefused(t *testing.T) {
	for _, w := range largestWakes() {
		w = Addressed(w)
		legs, err := w.Legs(WakeOpts{Quiet: true, Background: w.Type == WakeDeposit})
		if err != nil {
			t.Fatalf("%s: %v", w.Type, err)
		}
		fcm, _ := legTo(t, legs, "fcm")
		// The provider's own measure: the data as a map of strings, compact.
		data := map[string]string{}
		for k, v := range fcm.Data {
			data[k] = v.(string)
		}
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(data); err != nil {
			t.Fatal(err)
		}
		size := len(bytes.TrimRight(buf.Bytes(), "\n"))
		// MUTATION: a text field on the wake (or the wake sent twice, as keys and
		// as `wake`) — the provider answers PayloadTooLarge and no Google Play
		// phone is woken.
		if size > fcmDataBudget {
			t.Errorf("%s: the fcm data is %d bytes, the budget is %d (FCM refuses over %d)", w.Type, size, fcmDataBudget, fcmMaxDataBytes)
		}
		if size == 0 || len(data) == 0 {
			t.Errorf("%s: the provider refuses an fcm message with no data", w.Type)
		}
		// MUTATION: a key the gateway reserves (the collapse key put in the data
		// as `collapse_key`) — the host refuses the whole message, on every leg.
		for _, l := range legs {
			for k := range l.Data {
				if gatewayRefusesKey(k) {
					t.Errorf("%s: the %s leg uses the data key %q, which the gateway refuses", w.Type, l.TargetProvider, k)
				}
			}
			if strings.ContainsAny(l.MessageID, "\x00\n\r\t\x7f") {
				t.Errorf("%s: the gateway refuses a message id with a control character: %q", w.Type, l.MessageID)
			}
		}
	}
}

// The builder is the only way a push is made: a handler that
// writes its own PushMessage, or sends one it did not get from Wake.Legs, can
// put a name in a payload the helper never sees. Only these files may hold a
// PushMessage literal or a push_send_topic call: the builder itself and the
// definitions. No file may call push_send_v2, which pushes to an ACCOUNT
// (Orama's push_devices): the wrapper is gone, and so is any way to
// address a push by account.
var (
	commentLines  = regexp.MustCompile(`(?m)^\s*//.*$`)
	bannedPushUse = regexp.MustCompile(`PushMessage\{|\bPushSend(V2|Topic)?\(|push_send_v2|push_devices`)
)

func TestPush_onlyTheBuilderMakesAMessage(t *testing.T) {
	allowed := map[string]bool{
		"oramahost/pushwake.go":  true,
		"oramahost/pushtopic.go": true,
		"oramahost/oramahost.go": true,
	}
	files, err := filepath.Glob("../*/*.go")
	if err != nil || len(files) == 0 {
		t.Fatalf("no sources found: %v", err)
	}
	for _, f := range files {
		rel := filepath.ToSlash(strings.TrimPrefix(f, "../"))
		if strings.HasSuffix(rel, "_test.go") || strings.HasSuffix(rel, "testsupport.go") || allowed[rel] {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		code := commentLines.ReplaceAllString(string(src), "")
		if m := bannedPushUse.FindString(code); m != "" {
			t.Errorf("%s uses %s: build the push with oh.Wake and send it with oh.SendAccountWake or oh.SendTopicWake", rel, m)
		}
	}
}

// recorder is a testing.TB that records failures instead of failing the run, so
// the helper can be shown to fail.
type recorder struct {
	testing.TB
	errors []string
}

func (r *recorder) Helper() {}
func (r *recorder) Errorf(format string, args ...interface{}) {
	r.errors = append(r.errors, fmt.Sprintf(format, args...))
}
func (r *recorder) Fatalf(format string, args ...interface{}) {
	r.errors = append(r.errors, fmt.Sprintf(format, args...))
}

// push records one raw message as the host would have seen it.
func push(msg string) {
	ResetHost()
	Host.Pushes = []PushCall{{UserID: "u", Message: msg}}
}

func TestAssertPushesContentFree_failsOnWhatItGuards(t *testing.T) {
	const apnsHead = `{"title":"AnChat","body":"New message","target_provider":"apns","data":{"v":1,"type":"message.new",` +
		`"t":"0123456789abcdef","p":7,"mutable_content":true`
	const badgeHead = `{"target_provider":"ntfy","data":{"v":1,"type":"badge.sync","t":"0123456789abcdef","p":7,` +
		`"kind":"wake","silent":true`
	for name, c := range map[string]struct{ msg, want string }{
		"a planted name":     {apnsHead + `,"note":"Alice"}}`, "Alice"},
		"a stray key":        {apnsHead + `,"senderName":"x"}}`, "senderName"},
		"another type's key": {apnsHead + `,"event":"renewed"}}`, "event"},
		"a missing required": {strings.Replace(badgeHead, `"p":7,`, "", 1) + `}}`, `"p"`},
		// MUTATION: an id put back beside the position — every
		// member's wake carries the one value.
		"a message naming its conversation": {apnsHead + `,"conversationId":"c"}}`, "conversationId"},
		"a message naming itself":           {apnsHead + `,"messageId":"m"}}`, "messageId"},
		"a badge naming the chat read":      {badgeHead + `,"conversationId":"c"}}`, "conversationId"},
		"a join request naming the group": {`{"target_provider":"ntfy","data":{"v":1,"type":"join_request",` +
			`"t":"0123456789abcdef","conversationId":"c","kind":"wake","silent":false}}`, "conversationId"},
		"an alert naming its device": {`{"target_provider":"ntfy","data":{"v":1,"type":"security_alert",` +
			`"t":"0123456789abcdef","deviceId":"d","kind":"wake","silent":false}}`, "deviceId"},
		"a foreign title":        {strings.Replace(apnsHead, `"title":"AnChat"`, `"title":"Alice"`, 1) + `}}`, "title"},
		"a text body":            {strings.Replace(apnsHead, `"New message"`, `"Alice sent a photo"`, 1) + `}}`, "body"},
		"a body on the ntfy leg": {strings.Replace(apnsHead, `"apns"`, `"ntfy"`, 1) + `}}`, "ntfy body"},
		"an unknown type":        {strings.Replace(apnsHead, `message.new`, `message.secret`, 1) + `}}`, "not in the contract"},
		"an fcm leg with loose keys": {`{"target_provider":"fcm","data":{"wake":"{\"v\":1,\"type\":\"deposit\",\"t\":\"0123456789abcdef\",` +
			`\"kind\":\"wake\",\"silent\":false}","type":"deposit"}}`, "beside"},
		"an fcm wake that is not text": {`{"target_provider":"fcm","data":{"wake":{"v":1,"type":"deposit","t":"0123456789abcdef"}}}`, "must be a string"},
		"an fcm leg with a body":       {`{"body":"New message","target_provider":"fcm","data":{"wake":"{\"v\":1,\"type\":\"deposit\",\"t\":\"0123456789abcdef\"}"}}`, "has neither"},
		// MUTATION: the account put back on a wake beside its tag.
		"a deposit naming its account": {`{"target_provider":"ntfy","data":{"v":1,"type":"deposit","t":"0123456789abcdef",` +
			`"recipientUserId":"u","kind":"wake","silent":false}}`, "recipientUserId"},
		"a message naming its account": {apnsHead + `,"recipientUserId":"u"}}`, "recipientUserId"},
		"a message with no tag":        {strings.Replace(apnsHead, `"t":"0123456789abcdef",`, "", 1) + `}}`, `"t"`},
		"a stray key in an fcm wake": {`{"target_provider":"fcm","data":{"wake":"{\"v\":1,\"type\":\"deposit\",\"t\":\"0123456789abcdef\",` +
			`\"senderName\":\"x\"}"}}`, "senderName"},
	} {
		push(c.msg)
		r := &recorder{}
		AssertPushesContentFree(r, "Alice")
		if len(r.errors) == 0 {
			t.Errorf("%s: the helper let it through", name)
			continue
		}
		if !strings.Contains(strings.Join(r.errors, "\n"), c.want) && name != "a planted name" {
			t.Errorf("%s: failed, but not about %q: %v", name, c.want, r.errors)
		}
	}
	// And it passes a wake that follows the contract.
	push(apnsHead + `}}`)
	if r := (&recorder{}); AssertPushesContentFree(r) != 1 || len(r.errors) != 0 {
		t.Errorf("a valid wake failed: %v", r.errors)
	}
}

// No wake carries a count: the server holds no row of a DM or a
// private group, so what it could count was the public groups' unread alone.
func TestWakeLegs_noWakeCarriesABadge(t *testing.T) {
	for _, w := range largestWakes() {
		w = Addressed(w)
		legs, err := w.Legs(WakeOpts{})
		if err != nil {
			t.Fatalf("%s: %v", w.Type, err)
		}
		for _, l := range legs {
			// MUTATION: a count put back on a leg (the APS badge, or `badge` in the
			// data) — an iPhone's icon shows the public groups' count, often 0, and an
			// Android phone took a 0 for "dismiss every message notification".
			sent := asSent(t, l)
			if _, has := sent["badge"]; has {
				t.Errorf("%s: the %s leg sets a badge: %v", w.Type, l.TargetProvider, sent)
			}
			if _, has := l.Data["badge"]; has {
				t.Errorf("%s: the %s leg carries a count in its data: %v", w.Type, l.TargetProvider, l.Data)
			}
		}
	}
}

// A badge.sync names the read, on every leg, by its position on the reader's
// own feed: the device reads the chat there and dismisses that
// chat's notifications and no other. The chat itself is not in it.
func TestWakeLegs_aBadgeSyncNamesTheReadByItsPosition(t *testing.T) {
	legs, err := Wake{Type: WakeBadgeSync, Tag: TestPushTag, Position: 4}.Legs(WakeOpts{})
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range legs {
		data := asSent(t, l.Data)
		if l.TargetProvider == "fcm" {
			data = asSentText(t, l.Data[WakeKeyFCM])
		}
		// MUTATION: the position left out of the data — every device keeps the
		// notification of a chat read elsewhere.
		if data[WakeKeyPosition] != float64(4) {
			t.Errorf("the %s leg names the read: %v", l.TargetProvider, data)
		}
		if _, has := data["conversationId"]; has {
			t.Errorf("the %s leg names the chat: %v", l.TargetProvider, data)
		}
	}
}

// The quiet wake of a deposit: the app is woken and shows nothing.
func TestWakeLegs_aBackgroundDepositShowsNothing(t *testing.T) {
	legs, err := Addressed(Wake{Type: WakeDeposit}).Legs(WakeOpts{Background: true})
	if err != nil {
		t.Fatal(err)
	}
	apns, _ := legTo(t, legs, "apns")
	// MUTATION: the alert kept — an iPhone shows "New message" for a chat read on
	// another device; the extension flag kept — the extension runs for nothing.
	if apns.Title != "" || apns.Body != "" || apns.Sound != "" || apns.DataEnvelope ||
		apns.Data[WakeKeyContentAvailable] != true || apns.Priority != PushPriorityNormal {
		t.Fatalf("a background deposit is a content-available push: %+v", apns)
	}
	if _, has := apns.Data[WakeKeyMutableContent]; has {
		t.Fatalf("a background push runs no extension: %+v", apns)
	}
	ntfy, _ := legTo(t, legs, "ntfy")
	// MUTATION: no marker — the device cannot tell the quiet wake from a message's.
	if ntfy.Data[WakeKeyBackground] != true || ntfy.Data["silent"] != true {
		t.Fatalf("the Android wake says it is a background one: %v", ntfy.Data)
	}
	// An urgent deposit is unchanged: an alert, no marker.
	legs, _ = Addressed(Wake{Type: WakeDeposit}).Legs(WakeOpts{})
	apns, _ = legTo(t, legs, "apns")
	if apns.Body != "New message" || apns.Data[WakeKeyMutableContent] != true {
		t.Fatalf("an urgent deposit is an alert: %+v", apns)
	}
	if _, has := apns.Data[WakeKeyBackground]; has {
		t.Fatalf("an urgent deposit carries no background marker: %v", apns.Data)
	}
	// MUTATION: Background honoured on another type — a message made silent.
	if _, err := (Wake{Type: WakeMessage, Tag: TestPushTag, Position: 3}).Legs(WakeOpts{Background: true}); err == nil {
		t.Fatal("only a deposit is sent in the background")
	}
}

func asSentText(t *testing.T, v interface{}) map[string]interface{} {
	t.Helper()
	text, ok := v.(string)
	if !ok {
		t.Fatalf("not a text: %v", v)
	}
	var out map[string]interface{}
	if err := json.Unmarshal([]byte(text), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// A ring's collapse key is its own (`ring:` and 8 random hex): the
// server cannot tell which call a ring is, so no two rings may collapse.
func TestWakeLegs_aRingsCollapseKeyIsItsOwn(t *testing.T) {
	keyOf := func(typ string) string {
		legs, err := Wake{Type: typ, Tag: TestPushTag, Ring: testRingSeal, RingSecond: testRingSecond}.Legs(WakeOpts{})
		if err != nil {
			t.Fatal(err)
		}
		fcm, ok := legTo(t, legs, "fcm")
		if !ok {
			t.Fatalf("%s has an FCM leg", typ)
		}
		return fcm.MessageID
	}
	shape := regexp.MustCompile(`^ring:[0-9a-f]{8}$`)
	a, b, c := keyOf(WakeRing), keyOf(WakeRing), keyOf(WakeRingEnd)
	// MUTATION: one constant key — a ring replaces another call's waiting ring.
	if !shape.MatchString(a) || !shape.MatchString(c) || a == b {
		t.Fatalf("ring keys %q %q %q", a, b, c)
	}
}

// A security alert names the device it is about by the position, on the
// account's own topic, of the newest event naming it (no device id
// in a wake), and only when it is about one: the phone approving
// that device by its own link reads the device there and draws no banner for
// it. Wrong recovery words name nobody, and carry no position at all.
func TestPushSecurityAlert_namesTheDeviceByItsPosition(t *testing.T) {
	for _, c := range []struct {
		device string
		want   bool
	}{{"ios-new", true}, {"", false}} {
		ResetHost()
		ScriptDevices("apns")
		var asked []string
		Host.FeedPositionsOf = func(userID string) int64 { asked = append(asked, userID); return 41 }
		PushSecurityAlert("u", c.device)
		if len(Host.Pushes) == 0 {
			t.Fatalf("%q: no push sent", c.device)
		}
		for _, p := range Host.Pushes {
			has := strings.Contains(p.Message, `"p":41`)
			if has != c.want || strings.Contains(p.Message, "deviceId") || (c.device != "" && strings.Contains(p.Message, c.device)) {
				t.Errorf("device %q: position carried = %v, want %v, and never the id: %s", c.device, has, c.want, p.Message)
			}
		}
		if c.want {
			// MUTATION: the feed asked in place of the account topic — the device's
			// events are on `user/<uid>/account`.
			var args []interface{}
			for _, q := range Host.Queries {
				if q.Query == FeedPositionsSQL {
					_ = json.Unmarshal([]byte(q.Args), &args)
				}
			}
			if len(args) < 7 || args[0] != "/account" || args[5] != FieldDeviceID || args[6] != c.device {
				t.Errorf("the position is the account topic's, by device: %v", args)
			}
		} else if len(asked) != 0 {
			t.Errorf("an alert about no device reads no position: %v", asked)
		}
		AssertPushesContentFree(t)
	}
}
