//go:build !wasip1

// invitation-push-handler tells each freshly added invitee that a group asked
// for them. The wake says nothing about the group or who invited
// and names no id: the position of the invitation on the
// invitee's own feed; the inviter is excluded and a re-invite is a new push.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// The publisher's bytes, and the gateway's delivery of them.
const inviteWakePublished = `{"kind":"event","topic":"requests:invite","data":{"topic":"requests:invite","seq":7,"type":"participants.added",` +
	`"ids":{"conversation_id":"g1"},"extra":{"added_user_ids":["bob","carol","alice"],"inviter_user_id":"alice"}}}`

var inviteWake = oh.GatewayDelivery("requests:invite", []byte(inviteWakePublished))

func script(convRows string) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{convRows, `{"rows":[]}`} // the switch read: nobody is off
	oh.Host.RowsAffected = 1                                 // every claim is won
	oh.ScriptDevices("apns", "ntfy", "fcm")                  // three devices an account
}

func TestInvite_wakesEachInviteeWithItsOwnPositionOnly(t *testing.T) {
	script(`{"rows":[{"deleted":0,"name":"Secret Climbers"}]}`)
	out := oh.RunMain(t, main, inviteWake)
	if !strings.Contains(out, `"recipients":2`) || !strings.Contains(out, `"pushed":2`) {
		t.Fatalf("bob and carol, not the inviter: %s", out)
	}
	if n := oh.AssertPushesContentFree(t, "Secret Climbers", "added you", `"g1"`); n != 6 {
		t.Fatalf("one push to each of three devices (apns, ntfy, fcm) of each of two invitees; got %d", n)
	}
	apns := oh.PushesTo(t, "apns")[0]
	d := apns["data"].(map[string]interface{})
	// MUTATION: the inviter's id in the data — who invited whom goes to Apple;
	// the invitee's account put back beside the device's tag; the
	// group's id put back — every invitee's wake carries it.
	if d["type"] != "group_invitation" || d["p"] != float64(oh.TestPositionOf("bob")) ||
		d["t"] != oh.TestTagOf("bob", "apns") || d["conversationId"] != nil {
		t.Fatalf("bob's own position and tag, no group id; got %v", d)
	}
	// The position is the invitation's `conversation.created` on bob's feed.
	found := false
	for _, q := range oh.Host.Queries {
		if q.Query == oh.FeedPositionsSQL && strings.Contains(q.Args, `"conversation.created"`) &&
			strings.Contains(q.Args, `"g1"`) && strings.Contains(q.Args, `"/feed"`) {
			found = true
		}
	}
	if !found {
		t.Fatalf("the invitation's position read on the invitee's feed: %v", oh.Host.Queries)
	}
	if _, has := d["recipientUserId"]; has {
		t.Fatalf("no account in a wake: %v", d)
	}
	if _, has := d["inviterUserId"]; has || apns["body"] != "Group invitation" {
		t.Fatalf("a placeholder, no inviter; got %v", apns)
	}
}

func TestInvite_aDeletedGroupPushesNothing(t *testing.T) {
	script(`{"rows":[{"deleted":1}]}`)
	out := oh.RunMain(t, main, inviteWake)
	if !strings.Contains(out, "conv_deleted") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("nothing to tell: %s", out)
	}
}

func TestInvite_aReInviteIsANewPush_aDoubleDeliveryIsNot(t *testing.T) {
	script(`{"rows":[{"deleted":0}]}`)
	oh.RunMain(t, main, inviteWake)
	key := oh.Host.Executes[0].Args
	// The claim is per add: it names the wake's seq.
	if !strings.Contains(key, "invite:g1:bob:7") {
		t.Fatalf("the claim key carries the add's seq; got %s", key)
	}
	script(`{"rows":[{"deleted":0}]}`)
	oh.Host.RowsAffected = 0 // lost: a concurrent delivery owns it
	out := oh.RunMain(t, main, inviteWake)
	if !strings.Contains(out, `"pushed":0`) || len(oh.Host.Pushes) != 0 {
		t.Fatalf("the loser sends nothing: %s", out)
	}
}

func TestInvite_ignoresOtherWakes(t *testing.T) {
	script(`{"rows":[]}`)
	out := oh.RunMain(t, main, strings.Replace(inviteWake, "participants.added", "message.new", 1))
	if !strings.Contains(out, "non_participants_added") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("only an addition is pushed: %s", out)
	}
}

// The Settings switch: off stops the invitation's push; a missing
// settings row is ON (oramahost/notificationsgate.go).
func TestInvite_theSettingsSwitchOffPushesNothing(t *testing.T) {
	script(`{"rows":[{"deleted":0}]}`)
	oh.Host.QueryResults = []string{`{"rows":[{"deleted":0}]}`, `{"rows":[{"user_id":"bob"},{"user_id":"carol"}]}`}
	out := oh.RunMain(t, main, inviteWake)
	if !strings.Contains(out, "notifications_off") || len(oh.Host.Pushes) != 0 || len(oh.Host.Executes) != 0 {
		t.Fatalf("a silenced invitee is not woken and nothing is claimed: %s", out)
	}
}

func TestInvite_theSwitchIsReadWithTheSharedDefault(t *testing.T) {
	script(`{"rows":[{"deleted":0}]}`)
	oh.RunMain(t, main, inviteWake)
	if q := oh.Host.Queries[1].Query; !strings.Contains(q, "COALESCE(us_n.notifications_enabled, 1) = 0") {
		t.Fatalf("a missing row is ON; the read is %s", q)
	}
}

func TestInvite_aFailedSwitchReadIsRetryableNotOff(t *testing.T) {
	script(`{"rows":[{"deleted":0}]}`)
	oh.Host.QueryResults = []string{`{"rows":[{"deleted":0}]}`}
	out := oh.RunMain(t, main, inviteWake)
	if !strings.Contains(out, `"retryable":true`) || len(oh.Host.Pushes) != 0 {
		t.Fatalf("unknown is neither off nor on: %s", out)
	}
}

// A position that could not be read gives the claim back: a redelivery tries
// again, never a wake sent without the position it was owed.
func TestInvite_aFailedPositionReadGivesTheClaimBack(t *testing.T) {
	script(`{"rows":[{"deleted":0}]}`)
	oh.Host.FeedPositionsOf = nil // unscripted: the read fails
	out := oh.RunMain(t, main, inviteWake)
	if len(oh.Host.Pushes) != 0 || !strings.Contains(out, `"pushed":0`) {
		t.Fatalf("nothing is sent: %s", out)
	}
	released := false
	for _, e := range oh.Host.Executes {
		if strings.Contains(e.Query, "DELETE FROM request_push_log") {
			released = true
		}
	}
	if !released {
		t.Fatalf("the claim is given back: %v", oh.Host.Executes)
	}
}
