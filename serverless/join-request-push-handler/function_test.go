//go:build !wasip1

// join-request-push-handler pushes a join request to the group's admins. Only
// an admin who holds the role on an ACCEPTED membership is one: a pending OWNER or ADMIN row — an evicted owner's request to come
// back, an invitee promoted before accepting — is no admin, and a banner
// carrying someone else's request is not theirs to read.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestFetchAdmins_aRoleOnAnUnacceptedRowIsNotAnAdmin(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[{"user_id":"admin-1"},{"user_id":"admin-2"}]}`}

	got := fetchAdmins("g1", "requester")

	// MUTATION: the acceptance clause removed — a PENDING OWNER is pushed the
	// request they could approve themselves.
	if len(oh.Host.Queries) != 1 ||
		!strings.Contains(oh.Host.Queries[0].Query, "COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED'") ||
		!strings.Contains(oh.Host.Queries[0].Query, "left_at IS NULL") {
		t.Fatalf("admins are current, accepted members: %v", oh.Host.Queries)
	}
	if len(got) != 2 || got[0] != "admin-1" || got[1] != "admin-2" {
		t.Fatalf("every admin the read returns; got %v", got)
	}
}

// The publisher's bytes, and the gateway's delivery of them.
const joinWakePublished = `{"kind":"event","topic":"requests:join","data":{"topic":"requests:join","seq":2,"type":"join-request.created",` +
	`"ids":{"conversation_id":"g1","user_id":"zed","participant_id":"p1","requested_at":"2026-11-03T10:00:00Z"}}}`

var joinWake = oh.GatewayDelivery("requests:join", []byte(joinWakePublished))

func scriptJoin(convRows, adminRows string) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{convRows, adminRows, `{"rows":[]}`} // the switch read: nobody is off
	oh.Host.RowsAffected = 1                                            // every claim is won
	oh.ScriptDevices("apns", "ntfy", "fcm")                             // three devices an account
}

func TestJoinRequest_wakesEachAdminWithNoIdAndNoPosition(t *testing.T) {
	scriptJoin(`{"rows":[{"deleted":0,"name":"Secret Climbers"}]}`, `{"rows":[{"user_id":"admin-1"},{"user_id":"zed"},{"user_id":"admin-2"}]}`)
	out := oh.RunMain(t, main, joinWake)
	if !strings.Contains(out, `"recipients":2`) || !strings.Contains(out, `"pushed":2`) {
		t.Fatalf("both admins, not the requester: %s", out)
	}
	if n := oh.AssertPushesContentFree(t, "Secret Climbers", "wants to join", "zed"); n != 6 {
		t.Fatalf("one push to each of three devices (apns, ntfy, fcm) of each of two admins; got %d", n)
	}
	apns := oh.PushesTo(t, "apns")[0]
	d := apns["data"].(map[string]interface{})
	// MUTATION: the requester's id in the data — who asked to join goes to Apple.
	// MUTATION: the group's id, or a position on the admins' topic
	// (one counter for every admin), put back — every admin's wake shares it.
	if d["type"] != "join_request" || d["t"] != oh.TestTagOf("admin-1", "apns") || len(d) != 4 {
		t.Fatalf("v, type, the device's tag and the extension flag, nothing else; got %v", d)
	}
	for _, q := range oh.Host.Queries {
		if q.Query == oh.FeedPositionsSQL {
			t.Fatalf("a join request reads no position: %v", q)
		}
	}
	if _, has := d["recipientUserId"]; has {
		t.Fatalf("no account in a wake: %v", d)
	}
	if apns["body"] != "Join request" {
		t.Fatalf("a placeholder body; got %v", apns["body"])
	}
}

func TestJoinRequest_aDeletedGroupPushesNothing(t *testing.T) {
	scriptJoin(`{"rows":[{"deleted":1}]}`, `{"rows":[]}`)
	out := oh.RunMain(t, main, joinWake)
	if !strings.Contains(out, "conv_deleted") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("nothing to tell: %s", out)
	}
}

func TestJoinRequest_aWakeDeliveredTwicePushesOnce(t *testing.T) {
	scriptJoin(`{"rows":[{"deleted":0}]}`, `{"rows":[{"user_id":"admin-1"}]}`)
	oh.Host.RowsAffected = 0 // the claim is lost: a concurrent delivery owns it
	out := oh.RunMain(t, main, joinWake)
	if !strings.Contains(out, `"pushed":0`) || len(oh.Host.Pushes) != 0 {
		t.Fatalf("the loser sends nothing: %s", out)
	}
}

// The Settings switch: an admin who switched it off is not woken for
// a join request; the other admin still is. A missing settings row is ON.
func TestJoinRequest_anAdminWithTheSwitchOffIsNotWoken(t *testing.T) {
	scriptJoin(`{"rows":[{"deleted":0}]}`, `{"rows":[{"user_id":"admin-1"},{"user_id":"admin-2"}]}`)
	oh.Host.QueryResults[2] = `{"rows":[{"user_id":"admin-1"}]}`
	out := oh.RunMain(t, main, joinWake)
	if !strings.Contains(out, `"recipients":1`) || !strings.Contains(out, `"pushed":1`) {
		t.Fatalf("only the admin who left it on: %s", out)
	}
	for _, p := range oh.PushesTo(t, "apns") {
		if p["data"].(map[string]interface{})["t"] == oh.TestTagOf("admin-1", "apns") {
			t.Fatalf("the silenced admin was woken: %v", p)
		}
	}
}

func TestJoinRequest_everyAdminSilencedPushesNothing(t *testing.T) {
	scriptJoin(`{"rows":[{"deleted":0}]}`, `{"rows":[{"user_id":"admin-1"}]}`)
	oh.Host.QueryResults[2] = `{"rows":[{"user_id":"admin-1"}]}`
	out := oh.RunMain(t, main, joinWake)
	if !strings.Contains(out, "notifications_off") || len(oh.Host.Pushes) != 0 {
		t.Fatalf("nobody to wake: %s", out)
	}
}

func TestJoinRequest_theSwitchIsReadWithTheSharedDefault(t *testing.T) {
	scriptJoin(`{"rows":[{"deleted":0}]}`, `{"rows":[{"user_id":"admin-1"}]}`)
	oh.RunMain(t, main, joinWake)
	if q := oh.Host.Queries[2].Query; !strings.Contains(q, "COALESCE(us_n.notifications_enabled, 1) = 0") {
		t.Fatalf("a missing row is ON; the read is %s", q)
	}
}

func TestJoinRequest_aFailedSwitchReadIsRetryableNotOff(t *testing.T) {
	scriptJoin(`{"rows":[{"deleted":0}]}`, `{"rows":[{"user_id":"admin-1"}]}`)
	oh.Host.QueryResults = oh.Host.QueryResults[:2]
	out := oh.RunMain(t, main, joinWake)
	if !strings.Contains(out, `"retryable":true`) || len(oh.Host.Pushes) != 0 {
		t.Fatalf("unknown is neither off nor on: %s", out)
	}
}

// One push per admin per REQUEST, the request told apart by
// the wake's seq — the conversation's, allocated by the request's commit —
// never by the client's requested_at, which a sender could make fresh on every
// send. Old code: the claim was keyed "join:<participant>:<requested_at>".
func TestJoinRequest_theClaimIsKeyedOnTheWakesSeq(t *testing.T) {
	scriptJoin(`{"rows":[{"deleted":0}]}`, `{"rows":[{"user_id":"admin-1"}]}`)

	oh.RunMain(t, main, joinWake)

	claims := ""
	for _, e := range oh.Host.Executes {
		if strings.Contains(e.Query, "INSERT INTO request_push_log") {
			claims += e.Args
		}
	}
	if !strings.Contains(claims, `"join:p1:2"`) || strings.Contains(claims, "2026-11-03") {
		t.Fatalf("the claim is the request and the wake's seq; got %s", claims)
	}
}

// A wake without its seq names no request: skipped, never pushed on a key a
// sender could choose.
func TestJoinRequest_aWakeWithoutItsSeqIsSkipped(t *testing.T) {
	scriptJoin(`{"rows":[{"deleted":0}]}`, `{"rows":[{"user_id":"admin-1"}]}`)
	noSeq := strings.Replace(joinWakePublished, `"seq":2,`, ``, 1)

	out := oh.RunMain(t, main, oh.GatewayDelivery("requests:join", []byte(noSeq)))

	if !strings.Contains(out, "missing_ids") || len(oh.PushesTo(t, "apns")) != 0 {
		t.Fatalf("skipped, nothing pushed; got %s", out)
	}
}
