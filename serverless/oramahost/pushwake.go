package oramahost

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
)

// The content-free push wake.
//
// A push crosses the gateway and Apple's (or the ntfy relay's) servers, so it
// carries ids and nothing a person could read: no name, no group name, no text,
// no mention, reply or attachment wording. The device fetches the event with
// the ids, opens it under its own keys and composes the notification itself
// (iOS: the Notification Service Extension; Android: the native wake dispatch,
// fed by the ntfy service in the APK and by the FCM service in the Google Play
// build). Every
// push handler builds its messages here, from one Wake, so no handler can add a
// field of its own. The keys each type must and may carry are written out
// in pushwake_testsupport.go.

const (
	// WakeVersion is `v` of every wake payload: the shape the device parses.
	WakeVersion = 1

	// WakeTitle is the only title a wake ever has. A banner shown without the
	// extension's help (it failed, or the device is locked) still names the app
	// and nothing else.
	WakeTitle = "AnChat"

	// WakeKindNtfy is `kind` of the Android wake: the device reads it before
	// any branch that could render a notification.
	WakeKindNtfy = "wake"

	// WakeKeyFCM is the one Data key of the FCM leg. FCM data is a flat map of
	// strings, so the wake travels whole, as the JSON text of what the ntfy leg
	// posts: the Google Play build reads this key and nothing else, and hands
	// the text to the dispatch the ntfy service feeds.
	WakeKeyFCM = "wake"

	// WakeKeyMutableContent is a RESERVED Data key: the APNs
	// provider maps a truthy value to `aps.mutable-content: 1` and does not
	// repeat the key in the custom data. iOS runs a Notification Service
	// Extension only for an alert push carrying that flag. It is handled like
	// `content_available`, below.
	WakeKeyMutableContent = "mutable_content"

	// WakeKeyContentAvailable is the reserved Data key the APNs provider maps to
	// `aps.content-available: 1`, a silent wake that shows nothing.
	WakeKeyContentAvailable = "content_available"

	// WakeKeyVoIPMarker routes a message to the PushKit (apns_voip) device.
	WakeKeyVoIPMarker = "_apns_push_type"
)

// The wake types: `data.type` of every payload, on both legs.
const (
	WakeMessage       = "message.new"
	WakeMessagePinned = "message.pinned"
	WakeGroupInvite   = "group_invitation"
	WakeJoinRequest   = "join_request"
	WakeSpaceStarted  = "space_started"
	// No call has a wake of its own: a 1:1 call rings as WakeRing,
	// and so does a group call's invitee, through its door; the group
	// call's own wakes (call.ended / .answered / .missed, group_call.invite)
	// went with group-call-push-handler.
	WakeBadgeSync     = "badge.sync"
	WakePrekeysLow    = PrekeysLowPushType
	WakeSubscription  = "subscription"
	WakeSecurityAlert = "security_alert"
	// WakeDeposit: a deposit landed in a device's mailbox
	// (mailbox-push-handler). It names no sender, no conversation, no kind
	// and no account: it is sent to the mailbox's own device with
	// that device's tag `t`. The device pulls, opens and composes (mute and
	// request decided there). Sent with WakeOpts.Background it is the QUIET
	// wake of a deposit that tells nothing but must still reach a device
	// behind (an own device's read receipt, so the sibling's notification of
	// that chat goes away): an APNs background push and `background: true` on
	// the Android legs.
	WakeDeposit = "deposit"
	// WakeRing rings ONE device for a 1:1 call: a TOPIC
	// wake carrying the ring seal `r` the caller sealed for that device under
	// the per-contact ring key, which the phone opens in its PushKit / Android
	// handler to show the caller at once. The server cannot read `r`; it
	// copies it from the ring deposit's trigger (mailbox-push-handler). On an
	// iPhone it is a PushKit (VoIP) push to the device's VoIP topic.
	WakeRing = "ring"
	// WakeRingEnd ends a ring (`r` of phase "end": the caller cancelled, or
	// another device took the call) on a device whose app may not be
	// connected: an iPhone's background push on its alert topic, an Android
	// phone's data wake. It shows nothing itself.
	WakeRingEnd = "ring.end"
	// WakeMailboxFilling tells a device its mailbox is filling: a deposit crossed a high mark of one of the mailbox's rooms
	// (oramahost/mailboxfilling.go) while the device is not draining it. Sent
	// ONCE per fill, to the mailbox's own device: `{v, type, t}` and nothing
	// else. The device words it ("Messages are waiting for you. Open AnChat to
	// receive them.", modules/anchat-notify/wake-composition.json).
	WakeMailboxFilling = "mailbox.filling"
	// WakeReportsPending tells a REVIEWER's device that reports are open: a new report was made, or one has waited past the
	// reminder's mark. `{v, type, t}` and nothing else: no count, no kind, no
	// account, no group. The device words it ("New report to review",
	// modules/anchat-notify/wake-composition.json); the review itself is the
	// operator's page (`pnpm reports ui`), never the app.
	WakeReportsPending = "reports_pending"
	// WakeArchiveWants tells a HOLDER account's devices that a want for a public group's key
	// waits that they may answer (archivewantwake.go). Silent, `{v, type, t}`
	// and nothing else: no conversation, no key, no asker. The device runs its wants-pending
	// pass, which says where to look.
	WakeArchiveWants = "archive_wants"
)

// RingSealBytes is the length of a ring seal `r`: version,
// nonce, 768 bytes of padded plaintext, the tag. The server checks the length
// and nothing else: it holds no ring key.
const RingSealBytes = 797

// IsRingSeal reports whether s is a ring seal as the wire carries it: standard
// base64 of exactly RingSealBytes.
func IsRingSeal(s string) bool {
	if len(s) != base64.StdEncoding.EncodedLen(RingSealBytes) {
		return false
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(s)
	return err == nil && len(raw) == RingSealBytes
}

// WakeKeyRing is the key of a ring wake's seal.
const WakeKeyRing = "r"

// WakeKeyRingSecond is the key of a ring wake's server-stamped second (unix
// seconds, the moment the push handler sent it): the phone bounds a ring's staleness by it as well as by the
// seal's own start time, from the future side too.
const WakeKeyRingSecond = "ts"

// EVERY WAKE IS A TOPIC WAKE.
// It goes to ONE device's push topic (SendTopicWake) and carries that device's
// tag `t`, never an account: the deposit and the ring, and every
// other type, sent to each standing device of the account
// that named a topic on its mailbox row (SendAccountWake). The Wake has no
// field for an account, so no payload can name one; Legs refuses a wake
// without a tag.

// ringWakeTypes carry a ring seal (Wake.Ring) and no other type does.
var ringWakeTypes = map[string]bool{WakeRing: true, WakeRingEnd: true}

// WakeKeyTag is the key of a topic wake's tag.
const WakeKeyTag = "t"

// WakeKeyPosition is the key of an account wake's position `p`: the seq of the event the wake is about on the RECIPIENT'S OWN
// topic (feedposition.go), the only thing a wake says about what it is about.
const WakeKeyPosition = "p"

// positionWakeTypes may carry a position, and only they: the types whose
// device needs to know which item the wake is about. A join request rides the
// group's admins' topic, one counter for every admin, so it has none; a
// subscription's event and tier are enums of the account's own line; a
// deposit, a ring, the badge's sibling types and the filling alert name
// nothing. badge.sync must carry one (positionRequired): a badge wake that
// names no read is a dismissal of nothing.
var positionWakeTypes = map[string]bool{
	WakeMessage: true, WakeMessagePinned: true, WakeGroupInvite: true,
	WakeSpaceStarted: true, WakeBadgeSync: true, WakeSecurityAlert: true,
}

// PositionTopicOf is the kind of the recipient's own topic a type's position
// is on (feedposition.go): the account topic for a security alert, the feed
// for every other type that carries one.
func PositionTopicOf(wakeType string) string {
	if wakeType == WakeSecurityAlert {
		return PositionAccount
	}
	return PositionFeed
}

// WakeKeyBackground marks a deposit wake sent as a quiet, background one
// (WakeOpts.Background): the device pulls and shows nothing for the wake itself.
const WakeKeyBackground = "background"

// What a subscription wake says happened. The device composes the text from
// its own subscription row; no date or wording travels.
const (
	SubscriptionActivated   = "activated"   // a first purchase
	SubscriptionReactivated = "reactivated" // a purchase after an earlier subscription lapsed
	SubscriptionRenewed     = "renewed"     // an extension of one still active or in grace
	SubscriptionExpiring    = "expiring"    // the D-7, D-3 and D-1 reminders
	SubscriptionExpired     = "expired"     // the subscription has ended
	// SubscriptionPaymentIssue: a store subscription's renewal failed (grace,
	// billing retry, account hold): the owner fixes the payment at the store.
	SubscriptionPaymentIssue = "payment_issue"
)

// wakeAPNs is what the APNs leg of a type is.
type wakeAPNs int

const (
	wakeAPNsNone   wakeAPNs = iota // no iOS leg (a cancel reaches iOS by signaling)
	wakeAPNsAlert                  // alert + mutable-content: the extension composes it
	wakeAPNsSilent                 // content-available only: shows nothing
	wakeAPNsVoIP                   // PushKit: CallKit reports the call
)

type wakeSpec struct {
	apns wakeAPNs
	// placeholder is the body of the alert, shown only if the device cannot
	// compose the real one. One constant per type.
	placeholder string
	channel     string
	// android: the type reaches Android. ONE fact for both transports: a phone
	// is registered with exactly one provider (the APK with ntfy, the Google
	// Play build with fcm), so a type that has an Android leg is sent on both
	// and the gateway delivers each to the devices of its provider. Two flags
	// could disagree, and one channel's phones would then miss a type.
	android bool
}

var wakeSpecs = map[string]wakeSpec{
	WakeMessage:        {wakeAPNsAlert, "New message", "messages", true},
	WakeMessagePinned:  {wakeAPNsAlert, "New message", "messages", true},
	WakeGroupInvite:    {wakeAPNsAlert, "Group invitation", "requests", true},
	WakeJoinRequest:    {wakeAPNsAlert, "Join request", "requests", true},
	WakeSpaceStarted:   {wakeAPNsAlert, "Space started", "spaces", true},
	WakeSubscription:   {wakeAPNsAlert, "Subscription update", "subscription", true},
	WakeSecurityAlert:  {wakeAPNsAlert, "Security alert", "security", true},
	WakeRing:           {wakeAPNsVoIP, "", "calls", true},
	WakeRingEnd:        {wakeAPNsSilent, "", "calls", true},
	WakeBadgeSync:      {wakeAPNsSilent, "", "messages", true},
	WakePrekeysLow:     {wakeAPNsSilent, "", "messages", true},
	WakeDeposit:        {wakeAPNsAlert, "New message", "messages", true},
	WakeMailboxFilling: {wakeAPNsAlert, "Messages are waiting", "messages", true},
	WakeReportsPending: {wakeAPNsAlert, "Reports to review", "security", true},
	WakeArchiveWants:   {wakeAPNsSilent, "", "messages", true},
}

// Wake is one event the device is told to look at. Every field is a position,
// an enum or the device's own address: there is nowhere to put a name, a text
// or an id two recipients' wakes would share.
type Wake struct {
	Type string
	// Tag is the receiving device's push tag (IsPushTag): the one address a
	// wake carries. SendTopicWake's caller sets it, from the device's mailbox
	// row (SendAccountWake does it per device).
	Tag string
	// Ring is a ring wake's seal `r` (IsRingSeal), copied as it came; set on
	// WakeRing and WakeRingEnd, and on no other.
	Ring string
	// RingSecond is the server's second (unix) a ring wake is sent at; set on
	// WakeRing and WakeRingEnd (> 0), and on no other.
	RingSecond int64

	// Position is `p`: the seq of the event the wake is about on the
	// recipient's OWN topic (PositionTopicOf; feedposition.go), set per
	// recipient. 0 is no position: the device shows the type's generic wording.
	// Only positionWakeTypes carry one.
	Position int64

	// DeviceID is a `prekeys_low` wake's device: the device whose pool is low,
	// which is the device the wake goes to (its tag addresses it) and the only
	// one ever sent it. Its OWN id, in its own wakes: no other recipient's wake
	// carries it, so it groups nobody; the device's keeper checks
	// the wake is its own by it. Set on WakePrekeysLow, and on no other.
	DeviceID string

	// A subscription wake: enums of the account's own line, never an id.
	SubscriptionEvent string
	Tier              string
}

// WakeOpts is how the recipient is told, not what.
//
// There is NO badge: the server holds no row of a DM or a private
// group, so any unread total it counted was the public groups' alone and set
// the icon to a wrong number (or 0). The device composes the badge itself.
type WakeOpts struct {
	// Quiet delivers the banner without a sound: the rest of a burst in one
	// conversation. Nothing is withheld; only the sound is dropped.
	Quiet bool
	// QuietAPNs drops the sound of the APNs leg alone. An iPhone's banner is
	// drawn by the system with the sound the server names; an Android phone
	// composes its own from the wake, so the Android legs keep what Quiet
	// would have told them (a deposit's is not told).
	QuietAPNs bool
	// Background sends a deposit wake that shows nothing: the APNs leg a
	// content-available push (the app wakes, no banner, no extension) and the
	// Android legs `silent` with `background: true`, so the device pulls and
	// posts nothing for the wake itself. A deposit's alone: Legs refuses it on
	// any other type.
	Background bool
}

// Legs builds the messages to send, one per provider the type reaches, in the
// order APNs, ntfy, FCM. It refuses a wake that carries no device tag, a type it
// does not know, or a subscription that does not say what happened: a wake
// built wrong must fail loudly, not reach a phone as an empty banner.
func (w Wake) Legs(o WakeOpts) ([]PushMessage, error) {
	spec, ok := wakeSpecs[w.Type]
	if !ok {
		return nil, fmt.Errorf("push wake: unknown type %q", w.Type)
	}
	if !IsPushTag(w.Tag) {
		return nil, fmt.Errorf("push wake %q: no tag, or not 16 lowercase hex", w.Type)
	}
	if w.Type == WakeSubscription && !validSubscriptionEvent(w.SubscriptionEvent) {
		return nil, fmt.Errorf("push wake subscription: unknown event %q", w.SubscriptionEvent)
	}
	// A ring carries its seal, and nothing else does: a ring without one is a
	// ring the phone cannot open (it would ring nameless, or not at all).
	if ringWakeTypes[w.Type] != (w.Ring != "") {
		return nil, fmt.Errorf("push wake %q: a ring seal on a ring wake, and only there", w.Type)
	}
	if w.Ring != "" && !IsRingSeal(w.Ring) {
		return nil, fmt.Errorf("push wake %q: the ring seal is not base64 of %d bytes", w.Type, RingSealBytes)
	}
	if ringWakeTypes[w.Type] != (w.RingSecond > 0) {
		return nil, fmt.Errorf("push wake %q: a server second on a ring wake, and only there", w.Type)
	}
	// A background wake is a deposit's: a message or a call made silent would be
	// a notification the person never sees.
	if o.Background && w.Type != WakeDeposit {
		return nil, fmt.Errorf("push wake %q: only a deposit is sent in the background", w.Type)
	}
	// A device id on the low-pool wake alone, and always there.
	if (w.Type == WakePrekeysLow) != (w.DeviceID != "") {
		return nil, fmt.Errorf("push wake %q: a device id on a low-pool wake, and only there", w.Type)
	}
	// A position only where the type may carry one, and never a negative one.
	if w.Position < 0 || (w.Position > 0 && !positionWakeTypes[w.Type]) {
		return nil, fmt.Errorf("push wake %q: a position on a type that carries none", w.Type)
	}
	// badge.sync names the read on the reader's own feed: a device dismisses that
	// chat's notifications and no other, so one that names none would be a
	// dismissal of nothing, sent for nothing.
	if w.Type == WakeBadgeSync && w.Position == 0 {
		return nil, fmt.Errorf("push wake badge.sync: names no read")
	}
	channel := spec.channel
	var legs []PushMessage
	if leg, ok := w.apnsLeg(spec, channel, o); ok {
		legs = append(legs, leg)
	}
	if spec.android {
		// One map for both Android transports: ntfy posts it as its body, FCM
		// carries its JSON text. Built once, so the two cannot drift.
		data := w.androidData(o)
		fcm, err := w.fcmLeg(channel, data)
		if err != nil {
			return nil, err
		}
		legs = append(legs, w.ntfyLeg(channel, data), fcm)
	}
	return legs, nil
}

func validSubscriptionEvent(e string) bool {
	switch e {
	case SubscriptionActivated, SubscriptionReactivated, SubscriptionRenewed,
		SubscriptionExpiring, SubscriptionExpired, SubscriptionPaymentIssue:
		return true
	}
	return false
}

// data is the payload every leg shares: the ids the device opens the event with.
func (w Wake) data(o WakeOpts) map[string]interface{} {
	d := map[string]interface{}{
		"v":    WakeVersion,
		"type": w.Type,
	}
	// The device's tag, the only address (Legs refused a wake without one).
	d[WakeKeyTag] = w.Tag
	if w.Position > 0 {
		d[WakeKeyPosition] = w.Position
	}
	for k, v := range map[string]string{
		"deviceId": w.DeviceID,
		"event":    w.SubscriptionEvent,
		"tier":     w.Tier,
	} {
		if v != "" {
			d[k] = v
		}
	}
	if w.Ring != "" {
		d[WakeKeyRing] = w.Ring
		d[WakeKeyRingSecond] = w.RingSecond
	}
	switch w.Type {
	case WakeDeposit:
		if o.Background {
			d[WakeKeyBackground] = true
		}
	}
	return d
}

func (w Wake) apnsLeg(spec wakeSpec, channel string, o WakeOpts) (PushMessage, bool) {
	data := w.data(o)
	msg := PushMessage{Channel: channel, Priority: PushPriorityHigh, Data: data, TargetProvider: "apns"}
	kind := spec.apns
	if o.Background {
		kind = wakeAPNsSilent
	}
	switch kind {
	case wakeAPNsAlert:
		data[WakeKeyMutableContent] = true
		// The app and its extension read the wake from userInfo["body"]
		// (PushMessage.DataEnvelope).
		msg.DataEnvelope = true
		msg.Title = WakeTitle
		msg.Body = spec.placeholder
		if !o.Quiet && !o.QuietAPNs {
			msg.Sound = "default"
		}
	case wakeAPNsSilent:
		// Apple requires priority 5 for a background push.
		data[WakeKeyContentAvailable] = true
		msg.Priority = PushPriorityNormal
	case wakeAPNsVoIP:
		data[WakeKeyVoIPMarker] = "voip"
		// No title, no body: CallKit shows the call from the device's own contact
		// data. The sound keeps the push a valid one for the gateway, which
		// refuses a message with nothing to show or process.
		msg.Sound = "default"
		msg.TargetProvider = "apns_voip"
	default:
		return PushMessage{}, false
	}
	return msg, true
}

// androidData is the wake as an Android device parses it, whichever transport
// brought it: the type's keys plus `kind` (read first, before any branch that
// could render a notification) and `silent`.
func (w Wake) androidData(o WakeOpts) map[string]interface{} {
	data := w.data(o)
	data["kind"] = WakeKindNtfy
	data["silent"] = w.ntfySilent(o)
	return data
}

// ntfyLeg is the APK's message. Its Body is EMPTY on purpose: the gateway's
// ntfy provider then posts the Data JSON as the body (Orama
// pkg/push/providers/ntfy), the only structured payload ntfy relays to a
// subscriber.
func (w Wake) ntfyLeg(channel string, data map[string]interface{}) PushMessage {
	return PushMessage{Channel: channel, Priority: ntfyPriority(w.Type), Data: data, TargetProvider: "ntfy"}
}

// fcmLeg is the Google Play build's message: the same wake, as ONE string
// under `wake`. The gateway's FCM provider sends data only (no notification
// block, so the system draws nothing itself) and turns every value that is not
// a string into its JSON text: the wake's keys spread over the data would reach
// the phone as loose text with their types lost, so the whole wake is one text
// the device parses as it parses an ntfy body.
//
// Priority says what the provider does, not a choice made here: it sends every
// FCM message at HIGH, whatever the message asks (Orama providers/fcm).
func (w Wake) fcmLeg(channel string, data map[string]interface{}) (PushMessage, error) {
	text, err := json.Marshal(data)
	if err != nil {
		return PushMessage{}, fmt.Errorf("push wake %q: fcm leg: %w", w.Type, err)
	}
	return PushMessage{
		Channel:        channel,
		Priority:       PushPriorityHigh,
		Data:           map[string]interface{}{WakeKeyFCM: string(text)},
		TargetProvider: "fcm",
		MessageID:      w.collapseKey(),
	}, nil
}

// collapseKey is the FCM collapse key of the wake (the leg's MessageID).
//
// While a phone is off or asleep FCM holds its messages, and of those with one
// collapse key it keeps the last. It keeps at most FOUR distinct keys per
// device; past four it drops some, and does not say which. A wake is a signal
// to look, not the event itself, so two wakes of one kind are one.
//
// A KEY IS SEEN BY GOOGLE, so it is held to the wake's own rule:
// no id. It is the TYPE, for every type but a ring:
//
//	ring, ring.end    `ring:` and 8 random hex, a key per push: the server
//	                  cannot tell which call a ring is (its seal names it), so
//	                  it may not collapse two; a ring is sent once and rarely
//	                  (the ring budget), and the phone drops one it opens late
//	every other type  the type: wakes of one kind that waited together are one
//	                  "look", the newest; the device brings the subject up to
//	                  date from its own feed (it pulls it), never from the one
//	                  position the last wake names. A pin keeps a key apart from
//	                  a message (its own type): it never replaces the wake of an
//	                  unread message on a phone that is off.
func (w Wake) collapseKey() string {
	switch w.Type {
	case WakeRing, WakeRingEnd:
		return "ring:" + ringCollapseNonce()
	}
	return w.Type
}

// ringCollapseNonce is the random half of a ring's collapse key: 8 lowercase
// hex. A variable so a test can fix it.
var ringCollapseNonce = func() string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		// No entropy (the host's random source failed): the rings sent so share
		// one key, said in the log; a key is never empty.
		LogError("push wake ring: no entropy for the collapse key")
		return "00000000"
	}
	return hex.EncodeToString(b[:])
}

// ntfySilent: whether the Android notification, if the device composes one, is
// shown without a sound. Background types and a cancel show nothing.
func (w Wake) ntfySilent(o WakeOpts) bool {
	switch w.Type {
	case WakeRing:
		return false
	case WakeBadgeSync, WakePrekeysLow, WakeRingEnd, WakeArchiveWants:
		return true
	}
	return o.Quiet || o.Background
}

func ntfyPriority(t string) PushPriority {
	if t == WakeBadgeSync || t == WakePrekeysLow || t == WakeArchiveWants {
		return PushPriorityNormal
	}
	return PushPriorityHigh
}

// WakeOutcome is what sending a wake did, summed over its legs.
type WakeOutcome struct {
	// Devices counts the topics sent to (SendAccountWake: the account's
	// standing devices that named one; SendTopicWake: one).
	Devices int
	// Attempted and Succeeded count devices, as the gateway reports them.
	Attempted, Succeeded int
	// TransportErrors counts legs the gateway could not be asked at all (as
	// opposed to a device that refused): the cases a claim is released for.
	TransportErrors int
	// Results are the per-device answers of every leg. Nothing is cleaned up
	// from them: a token the provider reports dead takes its topics with it at
	// Orama, and no table of ours holds a token.
	Results []PushDeviceResult
	// TopicLapsed counts the topic sends the host answered TopicNotFound
	// (SendTopicWake). Orama gives one reason for "never registered" and
	// "expired" (hostfunctions/push_topic.go); a topic named on a mailbox row
	// was registered by its device, so here it means the registration lapsed
	// (30 days without a re-registration) or was replaced, or
	// its token died. Nothing is cleared: the device registers again on its
	// next pass.
	TopicLapsed int
}

// add sums another send into o.
func (o *WakeOutcome) add(other WakeOutcome) {
	o.Devices += other.Devices
	o.Attempted += other.Attempted
	o.Succeeded += other.Succeeded
	o.TransportErrors += other.TransportErrors
	o.Results = append(o.Results, other.Results...)
	o.TopicLapsed += other.TopicLapsed
}

// Fanout is what the outcome means to a fan-out's claim (RunFanout): pushed
// when any device took it, a transport failure (the claim is given back so a
// redelivery can try again) when none did and a leg could not be sent,
// otherwise not delivered (no device, or every device refused: the claim
// stays).
func (o WakeOutcome) Fanout() FanoutSent {
	switch {
	case o.Succeeded > 0:
		return FanoutPushed
	case o.TransportErrors > 0:
		return FanoutTransportFailed
	default:
		return FanoutNotDelivered
	}
}
