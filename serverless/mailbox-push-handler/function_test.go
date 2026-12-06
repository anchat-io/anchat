//go:build !wasip1

// mailbox-push-handler: every urgent deposit pushes its mailbox's DEVICE,
// through the topic it named, once however often its trigger is delivered,
// and every deposit push the same.
package main

import (
	"encoding/base64"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var (
	mbox  = strings.Repeat("b", 32)
	topic = strings.Repeat("c7", 32)
	tag   = "fedcba9876543210"
)

// ownerOf is the owner's read: the account, its device's topic on `provider`
// ("" for none named), and the notifications switch.
func ownerOf(provider string) string {
	if provider == "" {
		return `{"user_id":"user-r","push_topic_id":"","push_provider":"","push_tag":"","off":0}`
	}
	return `{"user_id":"user-r","push_topic_id":"` + topic + `","push_provider":"` + provider +
		`","push_tag":"` + tag + `","off":0}`
}

// onProvider is a commit answer whose owner's device is registered on `provider`.
func onProvider(answer, provider string) string {
	return strings.Replace(answer, ownerOf("apns"), ownerOf(provider), 1)
}

// trigger is what mailbox-deposit publishes for the urgent deposit at `seq`
// (oh.PublishMailboxWake), as the gateway delivers it.
func trigger(seq uint64) string {
	return oh.GatewayDelivery(oh.MailboxDepositedTopic, oh.WrapWake(oh.MailboxDepositedTopic, oh.WakeUp{
		Topic: oh.MailboxDepositedTopic, Seq: seq, Type: oh.MailboxDepositedEvent,
		IDs: map[string]string{"mailbox_id": mbox}}))
}

// claimed is the commit's answer: five results, in the order of
// oh.MailboxPushClaimOps and the owner's read: prune, audible mark, stamp,
// claim, owner. Whether the claim moved the mark, and the owner.
func claimed(moved bool) string { return decided(moved, moved, moved) }

// decided is the commit's answer with each fact apart: the claim moved the
// mark, the budget stamped the push, the audible minute was marked.
func decided(moved, stamped, audible bool) string {
	n := func(b bool) string {
		if b {
			return "1"
		}
		return "0"
	}
	return `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":` + n(audible) +
		`},{"rows_affected":` + n(stamped) + `},{"rows_affected":` + n(moved) +
		`},{"rows":[` + ownerOf("apns") + `]}]}`
}

func TestPush_anAccountWithNotificationsOffIsNotPushed(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{strings.Replace(claimed(true), `"off":0`, `"off":1`, 1)}
	out := oh.RunMain(t, main, trigger(7))
	// MUTATION: the switch not read — an iPhone rings for every DM with
	// notifications off.
	if len(oh.Host.Pushes) != 0 || !strings.Contains(out, "notifications_off") {
		t.Fatalf("no push for an account with notifications off: %s %v", out, oh.Host.Pushes)
	}
	if owner := oh.SQLOf(oh.CommitWith(t, "SET pushed_seq = ?", "FROM mailboxes m"), "FROM mailboxes m"); !strings.Contains(owner, "notifications_enabled") {
		t.Fatalf("the owner's read carries the switch: %s", owner)
	}
}

// apnsSound is the sound the APNs leg of the pushes carries, "" for none.
func apnsSound(t *testing.T) string {
	t.Helper()
	for _, p := range oh.Host.Pushes {
		if strings.Contains(p.Message, `"target_provider":"apns"`) {
			if strings.Contains(p.Message, `"sound":"default"`) {
				return "default"
			}
			return ""
		}
	}
	t.Fatalf("no APNs leg was sent: %v", oh.Host.Pushes)
	return ""
}

func TestPush_anUrgentDepositPushesItsOwnerTheSameWake(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{claimed(true)}
	out := oh.RunMain(t, main, trigger(7))
	ops := oh.CommitWith(t, "SET pushed_seq = ?", "FROM mailboxes")
	// MUTATION: the claim not held to a position above the mark — a trigger
	// delivered twice pushes twice.
	claim := oh.SQLOf(ops, "SET pushed_seq = ?")
	if !strings.Contains(claim, "AND pushed_seq < ?") || oh.ArgsOf(ops, "SET pushed_seq") != `[[7 `+mbox+` 7]]` {
		t.Fatalf("this deposit's position claimed, only upward: %s %s", claim, oh.ArgsOf(ops, "SET pushed_seq"))
	}
	// MUTATION: the claim before the audible mark and the stamp — they read the
	// mark the claim has already raised, and every push finds its position
	// claimed: nothing is ever stamped or audible.
	if len(ops) != 5 || !strings.Contains(ops[1].SQL, "audible_push_min") ||
		!strings.Contains(ops[2].SQL, "INSERT INTO user_lookups") || ops[3].SQL != claim {
		t.Fatalf("prune, audible mark, stamp, claim, owner, in that order: %+v", ops)
	}
	// MUTATION: an account wake (SendAccountWake) — every device of it is pushed, and
	// Apple and Google are told whose mailbox it is.
	if len(oh.Host.Pushes) != 1 || !strings.Contains(out, `"attempted":1`) {
		t.Fatalf("the device pushed, once: %s %v", out, oh.Host.Pushes)
	}
	if oh.AssertPushesContentFree(t) != 1 {
		t.Fatal("the push is a content-free wake")
	}
	for _, p := range oh.Host.Pushes {
		// MUTATION: a sender, a conversation, a kind or the account in the push.
		// The fcm leg carries the wake as one JSON text, its quotes escaped.
		wake := strings.ReplaceAll(p.Message, `\"`, `"`)
		if p.UserID != "topic:"+topic || !strings.Contains(wake, `"type":"deposit"`) ||
			!strings.Contains(wake, `"t":"`+tag+`"`) || strings.Contains(p.Message, "user-r") ||
			strings.Contains(p.Message, "recipientUserId") ||
			strings.Contains(p.Message, mbox) || strings.Contains(p.Message, "conversation") {
			t.Fatalf("the deposit wake to the device's topic, nothing else: %+v", p)
		}
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, mbox) || strings.Contains(l, "user-r") || strings.Contains(l, topic) || strings.Contains(l, tag) {
			t.Fatalf("a mailbox, an account, a topic or a tag in the log: %q", l)
		}
	}
	// MUTATION: the old cleanup kept — the deposit path touches push_devices.
	for _, e := range oh.Host.Executes {
		if strings.Contains(e.Query, "push_devices") {
			t.Fatalf("push_devices is not touched: %s", e.Query)
		}
	}
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "push_armed") {
			t.Fatalf("no push gate is read or written: %s", tx)
		}
	}
}

// Two messages while the phone's app stays closed: no ack between them, and
// both ring (on main every message rings; the product reference).
func TestPush_twoUrgentDepositsInARowWithNoAckBothPush(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{claimed(true), claimed(true)}
	oh.RunMain(t, main, trigger(7))
	first := len(oh.Host.Pushes)
	oh.RunMain(t, main, trigger(8))
	// MUTATION: the armed gate back (a push only until the device acks) — the
	// second message is silent on a phone that has not opened the app.
	if first != 1 || len(oh.Host.Pushes) != 2 {
		t.Fatalf("each deposit pushes the device: %d then %d", first, len(oh.Host.Pushes))
	}
	if !strings.Contains(oh.Host.TxOps[1], `"args":[8,"`+mbox+`",8]`) {
		t.Fatalf("the second claims its own position: %s", oh.Host.TxOps[1])
	}
}

// Pubsub delivers at least once: a trigger delivered again finds its position
// claimed and pushes nothing.
func TestPush_aTriggerDeliveredTwicePushesOnce(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{claimed(true), claimed(false)}
	oh.RunMain(t, main, trigger(7))
	out := oh.RunMain(t, main, trigger(7))
	// MUTATION: the claim's answer ignored — every redelivery rings again.
	if len(oh.Host.Pushes) != 1 || !strings.Contains(out, `"already_pushed"`) {
		t.Fatalf("one push for one deposit: %d, %s", len(oh.Host.Pushes), out)
	}
}

func TestPush_aTriggerWithoutItsPositionIsSkippedByName(t *testing.T) {
	oh.ResetHost()
	out := oh.RunMain(t, main, trigger(0))
	// MUTATION: a trigger with no position claimed at 0 — it never moves the
	// mark and pushes with no dedup, or claims a position no deposit has.
	if len(oh.Host.Pushes) != 0 || len(oh.Host.TxOps) != 0 || !strings.Contains(out, `"missing_ids"`) {
		t.Fatalf("skipped, nothing read: %s", out)
	}
}

// A topic is one provider's token: the run sends that provider's leg and no
// other. Whatever the gateway answers, the run acks ok, writes nothing after its
// claim, and the next deposit pushes on its own.
func TestPush_theTopicsOneLegAndWhatItAnswersWritesNothingMore(t *testing.T) {
	const (
		delivered = `{"ok":true,"devices_attempted":1,"devices_succeeded":1}`
		lapsed    = `{"ok":false,"devices_attempted":0,"devices_succeeded":0,"results":[{"reason":"TopicNotFound","unregistered":true}]}`
	)
	for _, provider := range []string{"apns", "fcm", "ntfy"} {
		for name, answer := range map[string]string{
			"delivered": delivered, "a lapsed topic": lapsed, "the gateway answered none": "not json",
		} {
			oh.ResetHost()
			oh.Host.TxResults = []string{onProvider(claimed(true), provider)}
			oh.Host.PushResults = []string{answer}
			out := oh.RunMain(t, main, trigger(7))
			// MUTATION: every leg sent to the topic — two of them land on a
			// token of another provider.
			if len(oh.Host.Pushes) != 1 || !strings.Contains(oh.Host.Pushes[0].Message, `"target_provider":"`+provider+`"`) ||
				!strings.Contains(out, `"ok":true`) {
				t.Fatalf("%s %s: the provider's one leg and an ok ack: %v, %s", provider, name, oh.Host.Pushes, out)
			}
			// MUTATION: a lapsed topic cleared from the row, or a claim given back
			// on a lost send — a redelivered trigger rings twice.
			if len(oh.Host.TxOps) != 1 || len(oh.Host.Executes) != 0 {
				t.Errorf("%s %s: the claim's commit and nothing after it: %v %v", provider, name, oh.Host.TxOps, oh.Host.Executes)
			}
			// MUTATION: a lapsed topic acked as a plain send — a week of pushes to a
			// dead topic reads as delivered, and nothing names it.
			if name == "a lapsed topic" && (!strings.Contains(out, `"topic_lapsed":1`) ||
				!strings.Contains(out, `"outcome":"topic_lapsed"`) || !loggedLapsed()) {
				t.Errorf("%s: a lapsed topic is named: %s %v", provider, out, oh.Host.Logs)
			}
			if name == "delivered" && (!strings.Contains(out, `"outcome":"sent"`) || loggedLapsed()) {
				t.Errorf("%s: a delivered push is sent, nothing lapsed: %s", provider, out)
			}
		}
	}
}

// A device that has named no topic yet is not pushed: the claim moved, a
// connected device was woken already.
func TestPush_aMailboxWithNoTopicIsSkippedByName(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{onProvider(claimed(true), "")}
	out := oh.RunMain(t, main, trigger(7))
	// MUTATION: the account pushed instead (SendAccountWake) — every device of it.
	if len(oh.Host.Pushes) != 0 || !strings.Contains(out, `"no_topic"`) || len(oh.Host.TxOps) != 1 {
		t.Fatalf("skipped by name, nothing more: %s %v", out, oh.Host.Pushes)
	}
}

// A row the device wrote through mailbox.push-topic is always well formed; one
// that is not is said, never sent.
func TestPush_aMalformedTopicRowIsNotSent(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{strings.Replace(claimed(true), `"push_tag":"`+tag+`"`, `"push_tag":"x"`, 1)}
	out := oh.RunMain(t, main, trigger(7))
	if len(oh.Host.Pushes) != 0 || !strings.Contains(out, `"SERVER_ERROR"`) {
		t.Fatalf("not sent: %s", out)
	}
}

func TestPush_vector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-push-handler-ops.json", []oh.OpsVectorEntry{
		{Name: "prune", Kind: "exec", SQL: oh.MailboxPushPruneSQL},
		{Name: "audible", Kind: "exec", SQL: oh.MailboxPushAudibleSQL},
		{Name: "stamp", Kind: "exec", SQL: oh.MailboxPushStampSQL},
		{Name: "claim", Kind: "exec", SQL: oh.MailboxPushClaimSQL},
		{Name: "owner", Kind: "query", SQL: ownerSQL},
		{Name: "ring claim", Kind: "exec", SQL: oh.MailboxRingClaimSQL},
		{Name: "ring owner", Kind: "query", SQL: ringOwnerSQL},
	})
}

// Any holder of a door may send urgent deposits: a mailbox's pushes are
// budgeted, in the claim's own commit. Over it the claim moves, the run says
// why and sends nothing.
func TestPush_aMailboxOverItsPushBudgetIsNotPushed(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{decided(true, false, false)}
	out := oh.RunMain(t, main, trigger(7))
	// MUTATION: the stamp's answer not read — a flood of urgent deposits from
	// one door pushes the phone as often as it is sent.
	if len(oh.Host.Pushes) != 0 || !strings.Contains(out, `"push_budget"`) || !strings.Contains(out, `"ok":true`) {
		t.Fatalf("no push over the budget, and an ok ack: %d, %s", len(oh.Host.Pushes), out)
	}
	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("the claim moved and nothing is written after it: %v", oh.Host.TxOps)
	}
}

func TestPush_theBudgetIsThePushOfAMailboxBelowThePeeksOfIt(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = 1_700_000_000_000
	oh.Host.TxResults = []string{claimed(true)}
	oh.RunMain(t, main, trigger(7))
	ops := oh.CommitWith(t, "INSERT INTO user_lookups")
	// MUTATION: another key — the stamps are never pruned with the delivery
	// plane's (`dep:`) and outlive the mailbox; or the deposit door's key, and a
	// push spends the door's deposits.
	if got := oh.ArgsOf(ops, "INSERT INTO user_lookups"); !strings.HasPrefix(got, "[[dep:push:"+mbox+" ") ||
		!strings.Contains(got, " 60 ") || !strings.Contains(got, " 600]") {
		t.Fatalf("the mailbox's push stamp, hourly and daily figures: %s", got)
	}
	// MUTATION: the peek budget at or below the push budget — the extension's
	// peeks answering the pushes are refused while the pushes still go.
	if oh.MailboxPeeksPerHour <= oh.MailboxPushesPerHour || oh.MailboxPeeksPerDay <= oh.MailboxPushesPerDay {
		t.Fatalf("a peek answers a push: its budget is above the push's")
	}
}

// One sound a minute: an iPhone's push within the minute of
// the last audible one has no sound; an Android phone's is not told to be quiet
// (the phone composes its own sound).
func TestPush_aSecondPushInTheMinuteIsQuietOnApnsAlone(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{decided(true, true, true), decided(true, true, false)}
	oh.RunMain(t, main, trigger(7))
	if apnsSound(t) != "default" {
		t.Fatalf("the first push of a minute rings")
	}
	oh.Host.Pushes = nil
	oh.RunMain(t, main, trigger(8))
	// MUTATION: the audible answer ignored — every message of a burst rings.
	if apnsSound(t) != "" {
		t.Fatalf("the second push in the minute is a quiet banner: %v", oh.Host.Pushes)
	}
	if len(oh.Host.Pushes) != 1 {
		t.Fatalf("a quiet push still goes: %d", len(oh.Host.Pushes))
	}
	for _, provider := range []string{"fcm", "ntfy"} {
		oh.ResetHost()
		oh.Host.TxResults = []string{onProvider(decided(true, true, false), provider)}
		oh.RunMain(t, main, trigger(8))
		for _, p := range oh.Host.Pushes {
			// MUTATION: Quiet instead of QuietAPNs — the Android wake is told
			// `silent: true` and the phone shows its banner without a sound the
			// device composes for itself.
			if strings.Contains(strings.ReplaceAll(p.Message, `\"`, `"`), `"silent":true`) {
				t.Fatalf("%s: only an iPhone's push is quiet: %s", provider, p.Message)
			}
		}
		if len(oh.Host.Pushes) != 1 {
			t.Fatalf("%s: pushed: %d", provider, len(oh.Host.Pushes))
		}
	}
}

// quietTrigger is what mailbox-deposit publishes for a deposit that asked for a
// quiet wake (oh.PublishMailboxWake with MailboxPushQuiet).
func quietTrigger(seq uint64) string {
	return oh.GatewayDelivery(oh.MailboxDepositedTopic, oh.WrapWake(oh.MailboxDepositedTopic, oh.WakeUp{
		Topic: oh.MailboxDepositedTopic, Seq: seq, Type: oh.MailboxDepositedEvent,
		IDs: map[string]string{"mailbox_id": mbox, oh.MailboxWakeKey: oh.MailboxWakeQuiet}}))
}

// quietDecided is a quiet claim's commit answer: prune, stamp, claim, owner (no
// audible mark).
func quietDecided(moved, stamped bool) string {
	n := func(b bool) string {
		if b {
			return "1"
		}
		return "0"
	}
	return `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":` + n(stamped) +
		`},{"rows_affected":` + n(moved) + `},{"rows":[` + ownerOf("apns") + `]}]}`
}

// An own device's read (a quiet wake): the account is pushed a background
// deposit wake — the app wakes and pulls, nothing is shown, nothing sounds —
// under the lower ceiling of the same budget, and the audible minute is left
// for the next message.
func TestPush_aQuietWakeIsABackgroundPushUnderTheLowerCeiling(t *testing.T) {
	for _, provider := range []string{"fcm", "ntfy"} {
		oh.ResetHost()
		oh.Host.TxResults = []string{onProvider(quietDecided(true, true), provider)}
		oh.RunMain(t, main, quietTrigger(9))
		if len(oh.Host.Pushes) != 1 || !strings.Contains(strings.ReplaceAll(oh.Host.Pushes[0].Message, `\"`, `"`), `"background":true`) {
			t.Fatalf("%s: a background wake: %v", provider, oh.Host.Pushes)
		}
	}
	oh.ResetHost()
	oh.Host.TxResults = []string{quietDecided(true, true)}
	out := oh.RunMain(t, main, quietTrigger(9))
	if !strings.Contains(out, `"attempted"`) || len(oh.Host.Pushes) != 1 {
		t.Fatalf("the device pushed: %d, %s", len(oh.Host.Pushes), out)
	}
	ops := oh.CommitWith(t, "SET pushed_seq = ?", "FROM mailboxes")
	// MUTATION: the audible minute marked for a quiet wake — the next message
	// within the minute is a silent banner on the iPhone.
	if strings.Contains(oh.SQLOf(ops, "audible_push_min"), "audible_push_min") || len(ops) != 4 {
		t.Fatalf("prune, stamp, claim, owner: no audible mark: %+v", ops)
	}
	// MUTATION: the full budget for a quiet wake — reading chats spends the pushes
	// a message needs.
	if got := oh.ArgsOf(ops, "INSERT INTO user_lookups"); !strings.Contains(got, " 30 ") || !strings.Contains(got, " 300]") {
		t.Fatalf("the quiet ceiling, half the budget: %s", got)
	}
	oh.AssertPushesContentFree(t)
	for _, p := range oh.Host.Pushes {
		wake := strings.ReplaceAll(p.Message, `\"`, `"`)
		// MUTATION: Background not passed — an iPhone shows "New message" for a
		// chat read on another device.
		if !strings.Contains(wake, `"background":true`) || strings.Contains(p.Message, `"sound"`) ||
			strings.Contains(p.Message, `"body":"New message"`) {
			t.Fatalf("a background deposit wake, nothing shown: %s", p.Message)
		}
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, "quiet") || strings.Contains(l, mbox) {
			t.Fatalf("the bit or the mailbox in the log: %q", l)
		}
	}
}

func TestPush_aQuietWakeOverItsCeilingIsNotPushed(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{quietDecided(true, false)}
	out := oh.RunMain(t, main, quietTrigger(9))
	if len(oh.Host.Pushes) != 0 || !strings.Contains(out, `"push_budget"`) {
		t.Fatalf("no push over the quiet ceiling: %d, %s", len(oh.Host.Pushes), out)
	}
}

func TestPush_aTriggerOfAnUnknownWakeIsSkippedByName(t *testing.T) {
	oh.ResetHost()
	tr := oh.GatewayDelivery(oh.MailboxDepositedTopic, oh.WrapWake(oh.MailboxDepositedTopic, oh.WakeUp{
		Topic: oh.MailboxDepositedTopic, Seq: 9, Type: oh.MailboxDepositedEvent,
		IDs: map[string]string{"mailbox_id": mbox, oh.MailboxWakeKey: "loud"}}))
	out := oh.RunMain(t, main, tr)
	if len(oh.Host.Pushes) != 0 || len(oh.Host.TxOps) != 0 || !strings.Contains(out, `"invalid_payload"`) {
		t.Fatalf("a wake this build does not know claims nothing: %s", out)
	}
}

// ── A ring ─────────────────────────────────────────

var (
	voipTopic = strings.Repeat("a9", 32)
	ringSeal  = base64.StdEncoding.EncodeToString(append([]byte{1}, make([]byte, oh.RingSealBytes-1)...))
)

// rang is the ring trigger mailbox-deposit publishes (oh.PublishMailboxRang).
func rang(seq uint64, phase string) string {
	return oh.GatewayDelivery(oh.MailboxRangTopic, oh.WrapWake(oh.MailboxRangTopic, oh.WakeUp{
		Topic: oh.MailboxRangTopic, Seq: seq, Type: oh.MailboxRangEvent,
		IDs: map[string]string{"mailbox_id": mbox, "r": ringSeal, "phase": phase}}))
}

// rung is the ring commit's answer: the claim moved (or not), the owner's row
// on `provider` (an iPhone with its VoIP topic).
func rung(moved bool, provider string) string {
	n := "0"
	if moved {
		n = "1"
	}
	voip := ""
	if provider == "apns" {
		voip = voipTopic
	}
	return `{"committed":true,"results":[{"rows_affected":` + n + `},{"rows":[{"user_id":"user-r","push_topic_id":"` + topic +
		`","push_provider":"` + provider + `","voip_topic_id":"` + voip + `","push_tag":"` + tag + `"}]}]}`
}

func TestRing_aStartRingsTheDevicesVoIPTopicOnAnIPhoneAndItsAlertTopicElsewhere(t *testing.T) {
	for provider, want := range map[string]struct{ topic, leg string }{
		"apns": {voipTopic, "apns_voip"}, "fcm": {topic, "fcm"}, "ntfy": {topic, "ntfy"},
	} {
		oh.ResetHost()
		oh.Host.ClockMs = 1_790_000_000_500
		oh.Host.TxResults = []string{rung(true, provider)}
		out := oh.RunMain(t, main, rang(9, "start"))
		// MUTATION: an iPhone rung on its alert topic — no CallKit, a banner.
		if len(oh.Host.Pushes) != 1 || oh.Host.Pushes[0].UserID != "topic:"+want.topic ||
			!strings.Contains(oh.Host.Pushes[0].Message, `"target_provider":"`+want.leg+`"`) || !strings.Contains(out, `"ok":true`) {
			t.Fatalf("%s: one push, to %s on %s: %v %s", provider, want.topic, want.leg, oh.Host.Pushes, out)
		}
		// The FCM leg carries the wake as one JSON text: read it unescaped.
		msg := strings.ReplaceAll(oh.Host.Pushes[0].Message, `\"`, `"`)
		// MUTATION: the seal or the tag dropped, or the account named.
		// MUTATION: no server second — the phone cannot bound a replayed ring.
		if !strings.Contains(msg, `"ts":1790000000`) {
			t.Fatalf("%s: the server's second: %s", provider, msg)
		}
		if !strings.Contains(msg, `"type":"ring"`) || !strings.Contains(msg, ringSeal[:40]) || !strings.Contains(msg, tag) ||
			strings.Contains(msg, "user-r") {
			t.Fatalf("%s: {v, type: ring, t, r} and no account: %s", provider, msg)
		}
		// MUTATION: the ring claimed on the deposit's mark — a later message's
		// push swallows it, or it a message's.
		// MUTATION: a high-water mark — a junk end at a higher
		// position makes a real ring below it `already_rung`.
		ops := oh.CommitWith(t, "INSERT INTO mailbox_rings")
		claim := oh.SQLOf(ops, "INSERT INTO mailbox_rings")
		if !strings.Contains(claim, "ON CONFLICT(mailbox_id, seq) DO NOTHING") || strings.Contains(claim, "<") {
			t.Fatalf("%s: one claim per ring deposit: %s", provider, claim)
		}
		if oh.SQLOf(ops, "pushed_seq") != "" || oh.SQLOf(ops, "user_lookups") != "" || oh.SQLOf(ops, "notifications_enabled") != "" {
			t.Fatalf("%s: the ring's own claim, no push budget, no notifications switch: %v", provider, ops)
		}
		for _, l := range oh.Host.Logs {
			if strings.Contains(l, ringSeal[:40]) || strings.Contains(l, mbox) {
				t.Fatalf("an id or the seal in the log: %q", l)
			}
		}
	}
}

func TestRing_anEndGoesToTheAlertTopicInTheBackground(t *testing.T) {
	for _, provider := range []string{"apns", "fcm", "ntfy"} {
		oh.ResetHost()
		oh.Host.TxResults = []string{rung(true, provider)}
		oh.RunMain(t, main, rang(9, "end"))
		// MUTATION: the end sent to the VoIP topic — iOS demands a reported
		// call for every PushKit push, and the end has none.
		if len(oh.Host.Pushes) != 1 || oh.Host.Pushes[0].UserID != "topic:"+topic ||
			!strings.Contains(strings.ReplaceAll(oh.Host.Pushes[0].Message, `\"`, `"`), `"type":"ring.end"`) {
			t.Fatalf("%s: the end on the alert topic: %v", provider, oh.Host.Pushes)
		}
		if provider == "apns" && !strings.Contains(oh.Host.Pushes[0].Message, `"content_available":true`) {
			t.Fatalf("an iPhone's end is a background push: %s", oh.Host.Pushes[0].Message)
		}
	}
}

func TestRing_aTriggerDeliveredAgainRingsOnce(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{rung(false, "apns")}
	out := oh.RunMain(t, main, rang(9, "start"))
	if len(oh.Host.Pushes) != 0 || !strings.Contains(out, "already_rung") {
		t.Fatalf("claimed already, nothing sent: %s", out)
	}
}

func TestRing_aDeviceWithNoTopicForItIsSkippedByName(t *testing.T) {
	oh.ResetHost()
	// An iPhone that named its alert topic and no VoIP topic.
	oh.Host.TxResults = []string{strings.Replace(rung(true, "apns"), `"voip_topic_id":"`+voipTopic+`"`, `"voip_topic_id":""`, 1)}
	out := oh.RunMain(t, main, rang(9, "start"))
	// MUTATION: the ring sent to the alert topic instead — a banner, no CallKit.
	if len(oh.Host.Pushes) != 0 || !strings.Contains(out, `"no_topic"`) {
		t.Fatalf("skipped by name: %s %v", out, oh.Host.Pushes)
	}
}

func TestRing_aTriggerWithoutASealOrAPhaseIsRefusedBeforeAnyWrite(t *testing.T) {
	for name, ids := range map[string]map[string]string{
		"no seal":       {"mailbox_id": mbox, "phase": "start"},
		"a short seal":  {"mailbox_id": mbox, "r": ringSeal[:64], "phase": "start"},
		"another phase": {"mailbox_id": mbox, "r": ringSeal, "phase": "ring"},
	} {
		oh.ResetHost()
		tr := oh.GatewayDelivery(oh.MailboxRangTopic, oh.WrapWake(oh.MailboxRangTopic, oh.WakeUp{
			Topic: oh.MailboxRangTopic, Seq: 9, Type: oh.MailboxRangEvent, IDs: ids}))
		out := oh.RunMain(t, main, tr)
		if len(oh.Host.TxOps) != 0 || len(oh.Host.Pushes) != 0 || !strings.Contains(out, "invalid_payload") {
			t.Fatalf("%s: refused before anything: %s", name, out)
		}
	}
}

// loggedLapsed reports whether the run said a lapsed topic by name.
func loggedLapsed() bool {
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, "topic_lapsed") {
			return true
		}
	}
	return false
}
