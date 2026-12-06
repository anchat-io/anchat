//go:build !wasip1

// space-push-broadcaster tells a group that a Space started — read back from
// the database, never from the wake, and once per member.
package main

import (
	"fmt"
	"os"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// The publisher's bytes, and the gateway's delivery of them.
const wakeForPublished = `{"kind":"event","topic":"spaces:push","data":{"topic":"spaces:push","seq":3,"type":"space.started","ids":{"space_id":"sp1","conversation_id":"g1"}}}`

var wakeFor = oh.GatewayDelivery("spaces:push", []byte(wakeForPublished))

func liveSpace(live int) string {
	return `{"rows":[{"space_id":"sp1","conversation_id":"g1","host_user_id":"alice","live":` +
		string(rune('0'+live)) + `,"group_name":"Climbers" }]}`
}

const notRecent = `{"rows":[{"n":0}]}`

func script(queries ...string) {
	oh.ResetHost()
	oh.Host.QueryResults = queries
	// The claims are a chunk's transaction (oh.RunFanout): every claim is won.
	oh.Host.TxAutoWhenEmpty = true
	// Three standing devices an account, one per provider.
	oh.ScriptDevices("apns", "ntfy", "fcm")
}

// pushedTo is whom the APNs devices' pushes went to, in order.
func pushedTo() []string {
	var out []string
	for _, p := range oh.Host.Pushes {
		if strings.Contains(p.Message, `"apns"`) {
			out = append(out, oh.PushOwner(p))
		}
	}
	return out
}

func TestBroadcast_tellsEveryMemberButTheHost(t *testing.T) {
	script(liveSpace(1), notRecent, `{"rows":[{"user_id":"bob"},{"user_id":"carol"}]}`, `[]`)
	out := oh.RunMain(t, main, wakeFor)
	if !strings.Contains(out, `"recipients":2`) || !strings.Contains(out, `"pushed":2`) {
		t.Fatalf("want two recipients, got %s", out)
	}
	if got := pushedTo(); len(got) != 2 || got[0] != "bob" || got[1] != "carol" {
		t.Fatalf("want bob and carol pushed, got %v", got)
	}
	// The group's name is on the fixture row and in no payload.
	if n := oh.AssertPushesContentFree(t, "Climbers", "started a Space", "alice"); n != 6 {
		t.Fatalf("one push to each of three devices of each of two members; got %d", n)
	}
	apns := oh.PushesTo(t, "apns")[0]
	data := apns["data"].(map[string]interface{})
	// MUTATION: the group's or the Space's id put back — every
	// member's wake carries them.
	if data["type"] != "space_started" || data["p"] != float64(oh.TestPositionOf("bob")) ||
		data["conversationId"] != nil || data["spaceId"] != nil || apns["body"] != "Space started" {
		t.Fatalf("bob's own position of the Space, no id; got %v", apns)
	}
	found := false
	for _, q := range oh.Host.Queries {
		if q.Query == oh.FeedPositionsSQL && strings.Contains(q.Args, `"space.started"`) && strings.Contains(q.Args, `"sp1"`) {
			found = true
		}
	}
	if !found {
		t.Fatal("the Space's position is read on the members' feeds, by its id")
	}
	// The recipients query excludes the host and the silenced.
	q := oh.Host.Queries[2].Query
	for _, want := range []string{"cp.user_id <> ?", "COALESCE(us_n.notifications_enabled, 1) = 0"} {
		if !strings.Contains(q, want) {
			t.Fatalf("recipients query lacks %s", want)
		}
	}
	// MUTATION: a mute read again: the mute is the account's
	// sealed record, applied on the device, and its server table is gone.
	if strings.Contains(q, "conversation_mutes") {
		t.Fatalf("no mute is read: %s", q)
	}
}

func TestBroadcast_pushesNothingForASpaceAlreadyOver(t *testing.T) {
	script(liveSpace(0))
	out := oh.RunMain(t, main, wakeFor)
	if !strings.Contains(out, `"not_live"`) || len(oh.Host.Pushes) != 0 {
		t.Fatalf("want no push, got %s and %d pushes", out, len(oh.Host.Pushes))
	}
}

func TestBroadcast_trustsNothingInTheWakeButTheSpaceId(t *testing.T) {
	// No such Space (or not in a live group): nothing is pushed, whatever the
	// wake claims about the group.
	script(`{"rows":[]}`)
	oh.RunMain(t, main, wakeFor)
	if len(oh.Host.Pushes) != 0 {
		t.Fatalf("want no push for a Space the database does not have")
	}
}

func TestBroadcast_aFailedReadIsNotNothingToDo(t *testing.T) {
	script() // the Space read finds the queue empty: a failed host call
	if out := oh.RunMain(t, main, wakeFor); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("want STORAGE_ERROR, got %s", out)
	}
}

func TestBroadcast_aWakeDeliveredTwicePushesOnce(t *testing.T) {
	script(liveSpace(1), notRecent, `{"rows":[{"user_id":"bob"}]}`, `[]`)
	oh.Host.TxResults = []string{oh.TxAutoLost} // the claim was taken by the first delivery
	oh.RunMain(t, main, wakeFor)
	if len(oh.Host.Pushes) != 0 {
		t.Fatalf("want no second push, got %d", len(oh.Host.Pushes))
	}
}

func TestBroadcast_ignoresOtherWakes(t *testing.T) {
	script()
	out := oh.RunMain(t, main, strings.Replace(wakeFor, "space.started", "space.ended", 1))
	if !strings.Contains(out, `"not_space_started"`) {
		t.Fatalf("want skipped, got %s", out)
	}
}

func TestBroadcast_releasesTheClaimOnlyWhenThePushCouldNotBeSent(t *testing.T) {
	script(liveSpace(1), notRecent, `{"rows":[{"user_id":"bob"}]}`, `[]`)
	oh.Host.PushResults = []string{"not json", "not json", "not json"} // every leg: a malformed host answer
	out := oh.RunMain(t, main, wakeFor)
	if !strings.Contains(out, `"failed":1`) {
		t.Fatalf("want one failed, got %s", out)
	}
	released := false
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "DELETE FROM request_push_log") {
			released = true
		}
	}
	if !released {
		t.Fatalf("a push that could not be sent must give its claim back for a redelivery")
	}
}

func TestBroadcast_aSpaceRestartedWithinTenMinutesRingsNobodyAgain(t *testing.T) {
	script(liveSpace(1), `{"rows":[{"n":1}]}`)
	out := oh.RunMain(t, main, wakeFor)
	if !strings.Contains(out, `"cooldown"`) || len(oh.Host.Pushes) != 0 {
		t.Fatalf("want no push within the cooldown, got %s", out)
	}
}

// A Space started in a public group at its ceiling
// tells all 1023 other members, each once, and no invocation runs past its
// timeout (oh.RunFanout; the measurement is message-push-handler's fanout_test).
func TestBroadcast_1024MembersEveryOneOnceWithinTheTimeout(t *testing.T) {
	var rows []string
	for i := 0; i < 1023; i++ {
		rows = append(rows, fmt.Sprintf(`{"user_id":"u%04d"}`, i))
	}
	members := `{"rows":[` + strings.Join(rows, ",") + `]}`
	const startMs = int64(1_000_000_000)
	told := map[string]int{}
	queue := []string{wakeFor}
	for runs := 0; len(queue) > 0; runs++ {
		if runs > 1000 {
			t.Fatal("the hand-offs never end")
		}
		input := queue[0]
		queue = queue[1:]
		if strings.Contains(input, "push_fanout_shard") {
			script(liveSpace(1), members, `[]`) // a shard reads no cooldown
		} else {
			script(liveSpace(1), notRecent, members, `[]`)
		}
		oh.Host.ClockMs, oh.Host.PushTakesMs, oh.Host.TxTakesMs = startMs, 1000, 20
		oh.RunMain(t, main, input)
		if elapsed := oh.Host.ClockMs - startMs; elapsed > int64(oh.FanoutTimeoutSeconds)*1000 {
			t.Fatalf("an invocation ran %d ms", elapsed)
		}
		for _, uid := range pushedTo() {
			told[uid]++
		}
		for _, a := range oh.Host.AsyncInvokes {
			queue = append(queue, a.Payload)
		}
	}
	for i := 0; i < 1023; i++ {
		if uid := fmt.Sprintf("u%04d", i); told[uid] != 1 {
			t.Fatalf("%s told %d times", uid, told[uid])
		}
	}
}

func TestBroadcast_theTimeoutIsTheBudgetsOwn(t *testing.T) {
	yaml, err := os.ReadFile("function.yaml")
	if err != nil || !strings.Contains(string(yaml), fmt.Sprintf("timeout: %d\n", oh.FanoutTimeoutSeconds)) {
		t.Fatalf("function.yaml's timeout is oh.FanoutTimeoutSeconds: %s %v", yaml, err)
	}
}
