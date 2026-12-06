//go:build !wasip1

// message-push-handler wakes a conversation's recipients with ids and nothing a
// person could read: no sender or group name, no text, and no word
// about a mention, a reply or an attachment. What it still reads (the mentions,
// the settings) only decides WHO is woken. No mute is read: a mute is the account's sealed record, applied on the device.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// Planted where the old handler read a name or a wording from: if any of it is
// ever read into a payload, AssertPushesContentFree names it.
const (
	secretGroup  = "Secret Climbers"
	secretSender = "Alice Wonderland"
)

func wakeOf(ids string) string {
	return oh.GatewayDelivery("messages:new", []byte(`{"kind":"event","topic":"messages:new","data":{"topic":"messages:new","seq":9,"type":"message.new","ids":`+ids+`}}`))
}

const plainWake = `{"message_id":"m1","conversation_id":"c1","sender_id":"alice"}`

// scriptedEnrichment scripts the one transaction fetchEnrichment reads: conversation,
// accepted participants, who has the Settings switch off, message metadata. (No
// parent group of a room is read: the wake names no
// conversation; `convType` only plants a type the handler must not branch on.)
func scriptedEnrichment(convType, participants, metadata string) string {
	return `{"committed":true,"results":[` +
		`{"kind":"query","rows":[{"conversation_type":"` + convType + `","name":"` + secretGroup + `","display_name":"` + secretSender + `","deleted":0}]},` +
		`{"kind":"query","rows":` + participants + `},` +
		`{"kind":"query","rows":[]},` +
		`{"kind":"query","rows":[{"metadata":` + metadata + `,"content_type":"IMAGE","is_reply":1}]}]}`
}

func script(tx string) {
	oh.ResetHost()
	oh.Host.TxResults = []string{tx}
	// The claims and the sounds are a chunk's transactions: every claim is won,
	// every sound is allowed.
	oh.Host.TxAutoWhenEmpty = true
	// Every account has three standing devices, one per provider, each with its
	// own push topic and tag.
	oh.ScriptDevices("apns", "ntfy", "fcm")
}

func member(id string) string {
	return `{"user_id":"` + id + `","notify":1}`
}

func apnsData(t *testing.T, i int) map[string]interface{} {
	t.Helper()
	legs := oh.PushesTo(t, "apns")
	if len(legs) <= i {
		t.Fatalf("want apns leg %d, have %d", i, len(legs))
	}
	return legs[i]["data"].(map[string]interface{})
}

func TestWake_aGroupMessageCarriesIdsOnly(t *testing.T) {
	meta := `"{\"mentioned_user_ids\":[\"carol\"],\"attachments\":[{\"attachment_type\":\"IMAGE\"}],\"text\":\"` + secretSender + `\"}"`
	script(scriptedEnrichment("GROUP",
		"["+member("alice")+","+member("bob")+","+member("carol")+"]",
		meta))
	out := oh.RunMain(t, main, wakeOf(plainWake))
	if !strings.Contains(out, `"recipients":2`) || !strings.Contains(out, `"pushed":2`) {
		t.Fatalf("bob and carol, not the sender: %s", out)
	}
	if n := oh.AssertPushesContentFree(t, secretGroup, secretSender, "mention", "photo", "replied", "Alice"); n != 6 {
		t.Fatalf("one push to each of three devices of each of two recipients; got %d", n)
	}
	d := apnsData(t, 0)
	// MUTATION: the account put back, or another device's tag.
	// MUTATION: an id put back, or the position of another account's feed.
	if d["type"] != "message.new" || d["p"] != float64(oh.TestPositionOf("bob")) ||
		d["t"] != oh.TestTagOf("bob", "apns") {
		t.Fatalf("the position on bob's own feed, and his device's own tag; got %v", d)
	}
	for _, key := range []string{"recipientUserId", "senderId", "conversationId", "messageId", "roomConversationId", "serverSeq"} {
		if _, has := d[key]; has {
			t.Fatalf("a wake carries no %s: %v", key, d)
		}
	}
	// The position read: the message's notice, on each recipient's own feed, the
	// chunk's in one statement.
	var reads int
	for _, q := range oh.Host.Queries {
		if q.Query == oh.FeedPositionsSQL {
			reads++
			if !strings.Contains(q.Args, `"message.notice"`) || !strings.Contains(q.Args, `"m1"`) ||
				!strings.Contains(q.Args, `"/feed"`) {
				t.Fatalf("the position of m1's notice on the feed: %s", q.Args)
			}
		}
	}
	if reads != 1 {
		t.Fatalf("one position read for the chunk, got %d", reads)
	}
}

// Two recipients of one group message are woken with no
// value in common but `v` and `type`. Apple, Google and the ntfy server see
// every leg: a conversation, message or group id in them, or one collapse key
// for the group, groups the members.
func TestWake_twoRecipientsOfOneMessageShareNoValue(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+","+member("carol")+"]", `""`))
	oh.RunMain(t, main, wakeOf(`{"message_id":"msg-of-the-group","conversation_id":"conv-of-the-group","sender_id":"alice"}`))
	byOwner := map[string][]map[string]interface{}{}
	for _, p := range oh.Host.Pushes {
		var msg map[string]interface{}
		if err := json.Unmarshal([]byte(p.Message), &msg); err != nil {
			t.Fatal(err)
		}
		data, _ := msg["data"].(map[string]interface{})
		if msg["target_provider"] == "fcm" {
			data = map[string]interface{}{}
			if err := json.Unmarshal([]byte(msg["data"].(map[string]interface{})["wake"].(string)), &data); err != nil {
				t.Fatal(err)
			}
			// The collapse key is seen by Google too: the type alone.
			if msg["message_id"] != "message.new" {
				t.Fatalf("the collapse key is the type: %v", msg["message_id"])
			}
		}
		if strings.Contains(p.Message, "of-the-group") {
			t.Fatalf("a leg names the conversation or the message: %s", p.Message)
		}
		byOwner[oh.PushOwner(p)] = append(byOwner[oh.PushOwner(p)], data)
	}
	if len(byOwner["bob"]) != 3 || len(byOwner["carol"]) != 3 {
		t.Fatalf("bob and carol on their three devices each: %v", byOwner)
	}
	shared := map[string]bool{"v": true, "type": true,
		// The delivery flags of a leg are the leg's, the same for everyone.
		"kind": true, "silent": true, "mutable_content": true, "content_available": true}
	for _, b := range byOwner["bob"] {
		for _, c := range byOwner["carol"] {
			for k, bv := range b {
				if shared[k] {
					continue
				}
				// MUTATION: a conversation, message or group id, or one position
				// for every member, put back on a leg.
				if cv, has := c[k]; has && fmt.Sprint(cv) == fmt.Sprint(bv) {
					t.Fatalf("bob's and carol's wakes share %s=%v: %v / %v", k, bv, b, c)
				}
			}
		}
	}
}

func TestWake_aMentionStillBypassesNotificationsOffButNeverShowsInThePayload(t *testing.T) {
	meta := `"{\"mentioned_user_ids\":[\"bob\"]}"`
	off := `{"user_id":"bob","notify":0}`
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+off+"]", meta))
	out := oh.RunMain(t, main, wakeOf(plainWake))
	// MUTATION: the mention bypass dropped — the silenced, mentioned user is not woken.
	if !strings.Contains(out, `"pushed":1`) {
		t.Fatalf("a mention rings through a conversation's notifications off: %s", out)
	}
	oh.AssertPushesContentFree(t, "mention")
	for _, p := range oh.Host.Pushes {
		if strings.Contains(strings.ToLower(p.Message), "mention") {
			t.Fatalf("the mention flag is a decision, not a field: %s", p.Message)
		}
	}
}

// A mute is the account's own sealed record, for every
// conversation, so the server reads none and wakes every accepted member with
// notifications on; the device decides from its record whether to show it.
func TestWake_noMuteIsReadEveryAcceptedMemberIsWoken(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]", `""`))
	out := oh.RunMain(t, main, wakeOf(plainWake))
	if !strings.Contains(out, `"pushed":1`) {
		t.Fatalf("bob is woken, the device applies its mute: %s", out)
	}
	// MUTATION: a mute read again — a table the server no longer has.
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "conversation_mutes") {
			t.Fatalf("no mute is read: %s", op)
		}
	}
}

// A pending group invitee is not woken for the group's messages: the
// participants read takes ACCEPTED rows only (a DM request's PENDING recipient
// was the one pending row woken here; DMs no longer reach the server).
func TestWake_aPendingInviteeIsNotRead(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]", `""`))
	oh.RunMain(t, main, wakeOf(plainWake))
	tx := strings.Join(oh.Host.TxOps, "")
	// MUTATION: PENDING read again — a pending invitee rung for every message.
	if strings.Contains(tx, "PENDING") || !strings.Contains(tx, "acceptance_status = 'ACCEPTED'") {
		t.Fatalf("accepted participants only: %s", tx)
	}
	if strings.Contains(tx, "conversation_type =") {
		t.Fatalf("no branch on the conversation's type: %s", tx)
	}
}

// A room's message names neither the room nor its group: the
// device reads both from its own feed at the position (oh.FeedPeekItemSQL
// answers the parent group), and no parent is read here.
func TestWake_aRoomMessageNamesNeitherTheRoomNorItsGroup(t *testing.T) {
	script(scriptedEnrichment("CHANNEL", "["+member("alice")+","+member("bob")+"]", `""`))
	oh.RunMain(t, main, wakeOf(`{"message_id":"m1","conversation_id":"the-room","sender_id":"alice"}`))
	oh.AssertPushesContentFree(t, secretGroup, "the-room")
	d := apnsData(t, 0)
	if _, has := d["roomConversationId"]; has {
		t.Fatalf("no room: %v", d)
	}
	// MUTATION: the parent group read again — a read for nothing.
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "group_rooms") {
			t.Fatalf("no parent group is read: %s", op)
		}
	}
}

// A pin's wake is about the PINNED message: its position is that message's
// notice on the recipient's feed, so the tap lands on it.
func TestWake_aPinIsAtThePinnedMessagesNotice(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]",
		`""`))
	oh.RunMain(t, main, wakeOf(`{"message_id":"pin1:pin","conversation_id":"c1","sender_id":"alice","kind":"message_pinned","deep_link_message_id":"m7"}`))
	oh.AssertPushesContentFree(t, secretSender, "pinned a message", "m7", "pin1")
	d := apnsData(t, 0)
	if d["type"] != "message.pinned" || d["p"] != float64(oh.TestPositionOf("bob")) {
		t.Fatalf("a pin at bob's own position; got %v", d)
	}
	// MUTATION: the synthetic pin id looked for — no notice has it, and no pin
	// wake would carry a position.
	for _, q := range oh.Host.Queries {
		if q.Query == oh.FeedPositionsSQL && (!strings.Contains(q.Args, `"m7"`) || strings.Contains(q.Args, "pin1")) {
			t.Fatalf("the position is the pinned message's notice: %s", q.Args)
		}
	}
}

// A recipient whose feed holds no notice of the message in its window is woken
// with no position: the device shows the generic wording. Never a 0.
func TestWake_noPositionInTheWindowIsNoKey(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]", `""`))
	oh.Host.FeedPositionsOf = func(string) int64 { return 0 }
	oh.RunMain(t, main, wakeOf(plainWake))
	oh.AssertPushesContentFree(t)
	if d := apnsData(t, 0); d["p"] != nil {
		t.Fatalf("no position is no key: %v", d)
	}
}

func TestWake_theRestOfABurstIsQuietOnBothLegs(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]",
		`""`))
	// The recipient claim is won, the sound claim is lost: the quiet window.
	oh.Host.TxResults = append(oh.Host.TxResults, oh.TxAuto, oh.TxAutoLost)
	oh.RunMain(t, main, wakeOf(plainWake))
	oh.AssertPushesContentFree(t)
	apns, ntfy := oh.PushesTo(t, "apns")[0], oh.PushesTo(t, "ntfy")[0]
	// MUTATION: the sound kept on a quiet banner — the burst rings per message.
	if _, has := apns["sound"]; has {
		t.Fatalf("a quiet banner has no sound: %v", apns)
	}
	if ntfy["data"].(map[string]interface{})["silent"] != true {
		t.Fatalf("the Android leg carries the same quiet: %v", ntfy)
	}
}

func TestWake_anAudibleMessageRingsAndSetsNoBadge(t *testing.T) {
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]",
		`""`))
	oh.RunMain(t, main, wakeOf(plainWake))
	apns := oh.PushesTo(t, "apns")[0]
	if apns["sound"] != "default" || apns["title"] != "AnChat" {
		t.Fatalf("an audible banner; got %v", apns)
	}
	// MUTATION: the server's count put back on the alert — the public groups' unread
	// alone (DMs and private groups are deposits), so an iPhone's
	// icon showed a wrong number, or 0, after every public message.
	if _, has := apns["badge"]; has {
		t.Fatalf("the server sets no badge: %v", apns)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "COUNT(m.message_id)") {
			t.Fatalf("no unread count is read: %s", q.Query)
		}
	}
}

func TestWake_notificationsOffForTheConversationSilencesAnUnmentionedRecipient(t *testing.T) {
	off := `{"user_id":"bob","notify":0}`
	script(scriptedEnrichment("GROUP", "["+member("alice")+","+off+"]", `""`))
	out := oh.RunMain(t, main, wakeOf(plainWake))
	// MUTATION: the per-conversation gate dropped — a recipient who turned the
	// group's notifications off is woken.
	if !strings.Contains(out, "no_recipients_after_filter") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("notifications off is a gate: %s", out)
	}
}

func TestWake_notificationsOffGloballyIsHardOffEvenForAMention(t *testing.T) {
	meta := `"{\"mentioned_user_ids\":[\"bob\"]}"`
	tx := scriptedEnrichment("GROUP", "["+member("alice")+","+member("bob")+"]", meta)
	tx = strings.Replace(tx, `{"kind":"query","rows":[]},`, `{"kind":"query","rows":[{"user_id":"bob","notify":0}]},`, 1)
	script(tx)
	out := oh.RunMain(t, main, wakeOf(plainWake))
	// MUTATION: the user_settings gate dropped or bypassed by the mention.
	if !strings.Contains(out, "no_recipients_after_filter") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("a user who turned all notifications off is never woken: %s", out)
	}
}
