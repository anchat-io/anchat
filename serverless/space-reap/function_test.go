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

func as(user string, queries ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-" + user
	oh.Host.QueryResults = append([]string{`[{"user_id":"` + user + `"}]`}, queries...)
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

func TestReap_endsASpacePastItsTimeLimitAtTheLimit(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[{"space_id":"sp1"}]`, liveSpace, members, `[]`, `[]`, `[]`, `[]`, `[]`, `[]`}
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"timed_out":1`) || !strings.Contains(out, `"read_failed":[]`) {
		t.Fatalf("want one timed out, got %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE spaces SET ended_at")
	args := oh.ArgsOf(ops, "UPDATE spaces")
	if !strings.Contains(args, "TIME_LIMIT") || !strings.Contains(args, "2026-09-30T21:00:00.000Z") {
		t.Fatalf("want a TIME_LIMIT end at ends_at, got %s", args)
	}
}

func TestReap_freesTheSeatOfASilentDevice(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[]`, `[{"space_id":"sp1","user_id":"carol","seat_key":"k1"}]`, liveSpace, members, `[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-c"}]`, `[]`, `[]`, `[]`, `[]`}
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, `"silent_seats":1`) {
		t.Fatalf("want one seat freed, got %s", out)
	}
	if !strings.Contains(oh.ArgsOf(oh.CommitWith(t, "INSERT INTO events"), "INSERT INTO events"), "SILENT") ||
		!announced("space.participant_left") {
		t.Fatalf("the freed seat must be announced as SILENT")
	}
	// MUTATION: no kick — an app that went quiet but a client that did not
	// stays in the room with no seat.
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].User != "carol" || w[0].Room != "sp1" ||
		w[0].Device != "did-c" {
		t.Fatalf("the seat freed, that device let go: %+v", w)
	}
}

func TestReap_freesTheSeatOfSomeoneNoLongerInTheGroup(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[]`, `[]`, `[{"space_id":"sp1","user_id":"carol","seat_key":"k1"}]`, liveSpace, members, `[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-c"}]`, `[]`, `[]`, `[]`}
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, `"removed_seats":1`) {
		t.Fatalf("want one seat freed, got %s", out)
	}
	if !strings.Contains(oh.ArgsOf(oh.CommitWith(t, "INSERT INTO events"), "INSERT INTO events"), "REMOVED") {
		t.Fatalf("want a REMOVED leave")
	}
	// MUTATION: no kick — someone out of the group goes on listening.
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].User != "carol" || w[0].Device != "did-c" {
		t.Fatalf("out of the group, carol's device let go: %+v", w)
	}
}

func TestReap_aReadThatFailsIsReportedNotCountedAsNothing(t *testing.T) {
	oh.ResetHost() // every read finds the queue empty: a failed host call
	out := oh.RunMain(t, main, `{}`)
	for _, step := range []string{"time_limit", "silent", "removed", "host_gone", "empty", "owed"} {
		if !strings.Contains(out, `"`+step+`"`) {
			t.Fatalf("want %s reported as failed, got %s", step, out)
		}
	}
}

func TestReap_endsASpaceWhoseHostHasGone(t *testing.T) {
	// The host's seats all freed (left, silent, out of the group): the host
	// leaving is the end for everyone.
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[]`, `[]`, `[]`, `[{"space_id":"sp1"}]`, liveSpace, members, `[]`, `[]`, `[]`}
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, `"host_gone":1`) {
		t.Fatalf("want one ended, got %s", out)
	}
	if !strings.Contains(oh.ArgsOf(oh.CommitWith(t, "UPDATE spaces SET ended_at"), "UPDATE spaces"), "HOST") {
		t.Fatalf("want a HOST end")
	}
}

func TestReap_aSilentDeviceIsLetGo_andItsOwnersOtherDeviceStays(t *testing.T) {
	oh.ResetHost()
	// The settle reads carol's freed seats owed a release: the silent one.
	// Her other device's seat is held, and is not among them.
	oh.Host.QueryResults = []string{`[]`, `[{"space_id":"sp1","user_id":"carol","seat_key":"k1"}]`, liveSpace, members, `[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-c"}]`, `[]`, `[]`, `[]`, `[]`}
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, `"silent_seats":1`) {
		t.Fatalf("want one seat freed, got %s", out)
	}
	// MUTATION: the person's kick — it reaches every device, and carol's
	// other phone is thrown out of a Space it is in; or none — the silent
	// device's session stays in the room with no seat.
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].Device != "did-c" {
		t.Fatalf("the silent device alone let go: %+v", w)
	}
}

// The seat is freed first and the person let go after the commit: a join
// landing in between is either before the free (then let go after it) or a new
// seat (then held). A kick that failed is owed on the freed seat.
func TestReap_freesThenLetsGo_andAKickTheSFURefusedStaysOwed(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[]`, `[]`, `[{"space_id":"sp1","user_id":"carol","seat_key":"k1"}]`, liveSpace, members, `[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-c"}]`, `[]`, `[]`, `[]`}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.RejectWebRTC = true
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: kicked before the free — a join between them re-admits a
	// person whose seat the free then takes, and nothing kicks again.
	if !strings.Contains(out, `"removed_seats":1`) || !strings.Contains(out, `"settle:k1"`) {
		t.Fatalf("freed, the release owed and said: %s", out)
	}
	for _, e := range oh.Host.Executes {
		if strings.Contains(e.Query, "released_at") {
			t.Fatalf("owed, not recorded settled: %+v", e)
		}
	}
}

func TestReap_aSilentSeatThatAnsweredMeanwhile_isNotFreed_norItsPersonLetGo(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[]`, `[{"space_id":"sp1","user_id":"carol","seat_key":"k1"}]`, liveSpace, members, `[]`, `[]`, `[]`, `[]`}
	oh.Host.TxResults = []string{oh.TxAutoLost}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"silent_seats":0`) || len(oh.Host.WebRTC) != 0 {
		t.Fatalf("a heartbeat or a join won: %s %+v", out, oh.Host.WebRTC)
	}
}

// A release a function or an earlier run could not make is made now, a
// bounded number a run, drawn at random.
func TestReap_settlesEveryReleaseStillOwed(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[]`, `[]`, `[]`, `[]`, `[]`, `[{"space_id":"sp1","user_id":"bob"}]`, endedSpace, `[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-c"}]`}
	oh.Host.RowsAffected = 1
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"settled":1`) || !strings.Contains(out, `"read_failed":[]`) {
		t.Fatalf("want one settled, got %s", out)
	}
	// MUTATION: no sweep — a kick that failed (a removal, a leave, an end) is
	// never tried again, and the person stays in the room with no seat.
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].User != "bob" || w[0].Device != "did-c" {
		t.Fatalf("bob's device let go: %+v", w)
	}
	var owed oh.SQLCall
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "released_at IS NULL") && strings.Contains(q.Query, "LIMIT") {
			owed = q
		}
	}
	// MUTATION: unbounded — one big backlog spends the run's SFU calls and
	// starves every removal after it. MUTATION: a fixed order — people whose
	// kicks keep failing hold every other debt back for good.
	if !strings.Contains(owed.Query, "ORDER BY RANDOM()") || !strings.Contains(owed.Args, "25") {
		t.Fatalf("drawn at random, bounded: %+v", owed)
	}
}

func TestReap_aSeatOfADeviceItsAccountRemoved_isFreedAsRemoved(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`[]`, `[]`, `[{"space_id":"sp1","user_id":"carol","seat_key":"k1"}]`, liveSpace, members, `[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-c"}]`, `[]`, `[]`, `[]`}
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.RowsAffected = 1
	if out := oh.RunMain(t, main, `{}`); !strings.Contains(out, `"removed_seats":1`) {
		t.Fatalf("want one seat freed, got %s", out)
	}
	var removedRead string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "conversation_participants cp") {
			removedRead = q.Query
		}
	}
	// MUTATION: only members who left the group — a removed phone keeps its
	// seat, and its session the room, until it falls silent.
	if !strings.Contains(removedRead, "FROM revoked_devices r") || !strings.Contains(removedRead, "r.device_id = p.device_id") {
		t.Fatalf("a removed device's seat is freed too: %s", removedRead)
	}
	if w := oh.Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].Device != "did-c" {
		t.Fatalf("its session let go: %+v", w)
	}
}
