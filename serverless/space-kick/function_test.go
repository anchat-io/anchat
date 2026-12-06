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
	oh.Host.QueryResults = append([]string{`[{"user_id":"` + user + `","is_active":1}]`}, queries...)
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

// seat is one participant row as SpaceSeatsOf reads it.
func seat(user, device string, left, kicked int) string {
	return `{"seat_key":"k-` + device + `","user_id":"` + user +
		`","has_left":` + string(rune('0'+left)) + `,"was_kicked":` + string(rune('0'+kicked)) + `}`
}

// seated is one held seat per user, each on a device named after them.
func seated(users ...string) string {
	rows := []string{}
	for _, u := range users {
		rows = append(rows, seat(u, "dev-"+u, 0, 0))
	}
	return "[" + strings.Join(rows, ",") + "]"
}

func TestKick_theHostCannotBeRemoved(t *testing.T) {
	as("bob", liveSpace, role("ADMIN"))
	if out := oh.RunMain(t, main, `{"space_id":"sp1","target_user_id":"alice"}`); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN, got %s", out)
	}
}

func TestKick_aMemberCannotRemoveAnyone(t *testing.T) {
	as("bob", liveSpace, role("MEMBER"))
	if out := oh.RunMain(t, main, `{"space_id":"sp1","target_user_id":"carol"}`); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN, got %s", out)
	}
}

// What SettleRoom reads after the removal: the seats the person holds now.
const noSeatLeft = `[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","owed":1}]`

func TestKick_theHostRemovesSomeoneForTheRestOfTheSpace(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), seated("alice", "carol"), members, noSeatLeft)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, `{"space_id":"sp1","target_user_id":"carol"}`); !strings.Contains(out, `"kicked":"carol"`) {
		t.Fatalf("want carol removed, got %s", out)
	}
	oh.CommitWith(t, "kicked_at = ?", "on_stage_at = NULL", "INSERT INTO events")
	if !announced("space.kicked") {
		t.Fatalf("the removal must be announced")
	}
	// MUTATION: no SFU step — a modified client goes on listening and talking
	// in a Space it was removed from.
	if c := oh.Host.WebRTC; len(c) != 1 || c[0].Op != "kick" || c[0].Room != "sp1" || c[0].User != "carol" {
		t.Fatalf("the SFU lets carol go: %+v", c)
	}
}

func TestKick_aRetryOfARemovalThatLandedIsOk(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), "["+seat("carol", "dev-carol", 1, 1)+"]", noSeatLeft)
	out := oh.RunMain(t, main, `{"space_id":"sp1","target_user_id":"carol"}`)
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing may be written again")
	}
	// MUTATION: the retry answers without the SFU — a removal whose kick
	// failed is never carried out.
	if c := oh.Host.WebRTC; len(c) != 1 || c[0].Op != "kick" || c[0].User != "carol" {
		t.Fatalf("the SFU told again: %+v", c)
	}
}

func TestKick_twoModeratorsRemovingTheSamePersonBothSucceed(t *testing.T) {
	// Read carol seated; the other moderator's removal landed before this write.
	as("alice", liveSpace, role("OWNER"), seated("alice", "carol"), members,
		liveSpace, "["+seat("carol", "dev-carol", 1, 1)+"]", noSeatLeft)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := oh.RunMain(t, main, `{"space_id":"sp1","target_user_id":"carol"}`); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
}

// The removal stands whatever the SFU answers: the kick is owed on the freed
// seats, space-reap tries it again, and the answer says it is not done yet.
func TestKick_theSFURefusing_leavesTheKickOwed_andSaysSo(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), seated("alice", "carol"), members, noSeatLeft)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.RejectWebRTC = true
	out := oh.RunMain(t, main, `{"space_id":"sp1","target_user_id":"carol"}`)
	// MUTATION: "released" claimed — the moderator is told the person is out
	// of a room they are still in.
	if !strings.Contains(out, `"kicked":"carol"`) || !strings.Contains(out, `"released":false`) {
		t.Fatalf("removed, not yet let go: %s", out)
	}
	// MUTATION: recorded settled anyway — space-reap never tries it again.
	for _, e := range oh.Host.Executes {
		if strings.Contains(e.Query, "released_at") {
			t.Fatalf("owed, not recorded settled: %+v", e)
		}
	}
}

func TestKick_aRemovalThatDidNotLand_kicksNobody(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), seated("alice", "carol"), members, liveSpace, seated("alice"))
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := oh.RunMain(t, main, `{"space_id":"sp1","target_user_id":"carol"}`); !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("want NOT_FOUND, got %s", out)
	}
	if len(oh.Host.WebRTC) != 0 {
		t.Fatalf("nobody kicked: %+v", oh.Host.WebRTC)
	}
}
