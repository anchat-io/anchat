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

const beat = `{"space_id":"sp1","device_id":"ios-carol"}`

func TestHeartbeat_aSeatedMemberKeepsTheSeat(t *testing.T) {
	as("carol", liveSpace, role("MEMBER"))
	oh.Host.RowsAffected = 1
	if out := oh.RunMain(t, main, beat); !strings.Contains(out, `"seated":true`) {
		t.Fatalf("want seated, got %s", out)
	}
}

func TestHeartbeat_someoneWhoLeftTheGroupKeepsNothing(t *testing.T) {
	as("carol", liveSpace, notMember)
	if out := oh.RunMain(t, main, beat); !strings.Contains(out, `"seated":false`) {
		t.Fatalf("want seated false, got %s", out)
	}
	if len(oh.Host.Executes) != 0 {
		t.Fatalf("nothing may be written")
	}
}

func TestHeartbeat_anEndedSpaceHasNoSeats(t *testing.T) {
	as("carol", endedSpace)
	if out := oh.RunMain(t, main, beat); !strings.Contains(out, `"seated":false`) {
		t.Fatalf("want seated false, got %s", out)
	}
}

func TestHeartbeat_aFailedReadIsSaid(t *testing.T) {
	as("carol")
	if out := oh.RunMain(t, main, beat); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("want STORAGE_ERROR, got %s", out)
	}
}

func TestHeartbeat_aMembershipReadThatFailsIsNotALostSeat(t *testing.T) {
	as("carol", liveSpace) // the role read finds the queue empty: a failed host call
	if out := oh.RunMain(t, main, beat); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("want STORAGE_ERROR, never seated:false, got %s", out)
	}
}
