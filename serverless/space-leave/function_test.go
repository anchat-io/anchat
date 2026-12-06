//go:build !wasip1

package main

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const liveSpace = `[{"space_id":"sp1","conversation_id":"g1","host_user_id":"alice","host_tier":"PREMIUM","max_participants":4,"started_at":"2026-09-30T20:00:00.000Z","ends_at":"2026-09-30T21:00:00.000Z","ended_at":"","live":1}]`
const endedSpace = `[{"space_id":"sp1","conversation_id":"g1","host_user_id":"alice","host_tier":"PREMIUM","max_participants":4,"started_at":"2026-09-30T20:00:00.000Z","ends_at":"2026-09-30T21:00:00.000Z","ended_at":"2026-09-30T21:00:00.000Z","live":0}]`
const members = `[{"user_id":"alice"},{"user_id":"bob"},{"user_id":"carol"}]`

func role(r string) string { return `[{"role":"` + r + `"}]` }

const notMember = `[]`

// standingOfTheDevice is the device-standing batch of a device of the
// caller's account, bound to the caller's session (oh.RequireActiveDevice).
const standingOfTheDevice = `{"results":[{"rows":[{"device_id":"d","lapsed":0}]},{"rows":[]},{"rows":[]},{"rows":[]},` +
	oh.BoundToTheCaller + `]}`

func as(user string, queries ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-" + user
	oh.Host.QueryResults = append([]string{`[{"user_id":"` + user + `","is_active":1}]`}, queries...)
	// The device the caller names: listed, and bound to the caller's session.
	oh.Host.BatchResults = []string{standingOfTheDevice}
	oh.Host.RowsAffected = 1 // a freed seat recorded settled
}

// announced — a wake of eventType went out (batch entries carry base64 data).
func announced(eventType string) bool {
	for _, p := range oh.Host.Publishes {
		var batch []struct {
			Data string `json:"data_base64"`
		}
		if json.Unmarshal([]byte(p.Data), &batch) == nil {
			for _, e := range batch {
				if raw, err := base64.StdEncoding.DecodeString(e.Data); err == nil &&
					strings.Contains(string(raw), eventType) {
					return true
				}
			}
		}
		if strings.Contains(p.Data, eventType) {
			return true
		}
	}
	return false
}

const held = `[{"seat_key":"k1","held":1,"just_left":0,"kicked":0}]`

// What SettleRoom reads after the leave: the person's freed seats still owed a
// release, each with the session it admitted — the one the leave freed, here,
// whether or not another device of theirs still sits there.
const seatless = `[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-test"}]`
const oneLeft = seatless

func TestLeave_freesTheSeatAndTellsEveryone(t *testing.T) {
	as("carol", liveSpace, held, members, seatless)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, `{"space_id":"sp1","device_id":"ios-carol"}`); !strings.Contains(out, `"left":true`) {
		t.Fatalf("want left, got %s", out)
	}
	// MUTATION: no release — a modified client that leaves goes on listening
	// with no seat.
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].User != "carol" || w[0].Room != "sp1" ||
		w[0].Device != oh.TestSessionDeviceID {
		t.Fatalf("the seat gone, the room lets that device go: %+v", w)
	}
	// The stage goes with the seat: coming back starts off it.
	ops := oh.CommitWith(t, "SET left_at", "on_stage_at = NULL", "INSERT INTO events")
	if strings.Contains(oh.ArgsOf(ops, "INSERT INTO events"), "ios-carol") {
		t.Fatalf("no member may be told a device id")
	}
	if !announced("space.participant_left") {
		t.Fatalf("the leave must be announced")
	}
}

func TestLeave_aSeatAlreadyFreeIsOk(t *testing.T) {
	as("carol", liveSpace, `[]`, seatless)
	if out := oh.RunMain(t, main, `{"space_id":"sp1","device_id":"ios-carol"}`); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
	// MUTATION: a retry answers without the SFU — a leave whose release
	// failed never releases.
	if len(oh.Host.WebRTC) != 1 {
		t.Fatalf("released again: %+v", oh.Host.WebRTC)
	}
	if len(oh.Host.TxOps) != 1 || announced("space.participant_left") { // the standing batch only
		t.Fatalf("nothing changed, nothing to write or announce")
	}
}

func TestLeave_theHostLeavingEndsItForEveryone(t *testing.T) {
	// alice is the host: her last seat goes, and the Space with it.
	as("alice", liveSpace, held, members, `[{"seats":1,"held":0}]`, members, `[{"user_id":"bob"}]`, seatless, seatless)
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	out := oh.RunMain(t, main, `{"space_id":"sp1","device_id":"ios-alice"}`)
	if !strings.Contains(out, `"ended":true`) {
		t.Fatalf("want the Space ended, got %s", out)
	}
	if !announced("space.ended") {
		t.Fatalf("the end must be announced")
	}
	// The room cleared of everyone the end freed, and the host let go.
	if w := oh.Host.WebRTC; len(w) != 2 || w[0].User != "bob" || w[1].User != "alice" {
		t.Fatalf("the room cleared, the host let go: %+v", w)
	}
}

func TestLeave_theHostWithAnotherDeviceStillInKeepsItGoing(t *testing.T) {
	as("alice", liveSpace, held, members, `[{"seats":2,"held":1}]`, oneLeft)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, `{"space_id":"sp1","device_id":"ios-alice"}`)
	if !strings.Contains(out, `"ended":false`) || announced("space.ended") {
		t.Fatalf("want the Space going on, got %s", out)
	}
}

func TestLeave_aMemberLeavingEndsNothing(t *testing.T) {
	as("carol", liveSpace, held, members, oneLeft)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, `{"space_id":"sp1","device_id":"ios-carol"}`)
	if !strings.Contains(out, `"ended":false`) || len(oh.Host.TxOps) != 2 {
		t.Fatalf("want only the seat freed, got %s", out)
	}
	// MUTATION: the person's kick — it reaches every device, so carol's other
	// phone is thrown out of a Space it is in; or none — the leaving device's
	// session goes on listening with no seat.
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].Device != oh.TestSessionDeviceID {
		t.Fatalf("the leaving device alone let go: %+v", w)
	}
}

// The leave stands whatever the SFU answers: the release is owed on the freed
// seat, space-reap tries it again, and the answer says it is not done yet.
func TestLeave_aReleaseTheSFURefused_staysOwed_andIsSaid(t *testing.T) {
	as("carol", liveSpace, held, members, seatless)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.RejectWebRTC = true
	out := oh.RunMain(t, main, `{"space_id":"sp1","device_id":"ios-carol"}`)
	if !strings.Contains(out, `"left":true`) || !strings.Contains(out, `"released":false`) {
		t.Fatalf("left, not yet let go: %s", out)
	}
	for _, e := range oh.Host.Executes {
		if strings.Contains(e.Query, "released_at") {
			t.Fatalf("owed, not recorded settled: %+v", e)
		}
	}
}

func TestLeave_aSeatNamedThroughASessionItIsNotBoundTo_isNotFreed(t *testing.T) {
	as("carol", liveSpace, held, members, seatless)
	// A removed phone, or a script with the seed, naming carol's device.
	oh.Host.CallerDeviceID = "did-of-someone-else"
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, `{"space_id":"sp1","device_id":"ios-carol"}`)
	// MUTATION: no device check — another device's seat freed, its session
	// kicked, and the host's Space ended for everyone.
	if !strings.Contains(out, `"DEVICE_SESSION_MISMATCH"`) || len(oh.Host.WebRTC) != 0 || len(oh.Host.TxOps) != 1 {
		t.Fatalf("refused, nothing freed or kicked: %s %+v", out, oh.Host.WebRTC)
	}
}
