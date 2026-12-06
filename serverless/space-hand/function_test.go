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

const raise = `{"space_id":"sp1","device_id":"ios-carol","raised":true}`

func TestHand_aParticipantRaisesAndEveryoneHears(t *testing.T) {
	as("carol", liveSpace, role("MEMBER"), `[{"seat_key":"k1","raised":0}]`, members)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, raise); !strings.Contains(out, `"raised":true`) {
		t.Fatalf("want raised, got %s", out)
	}
	ops := oh.CommitWith(t, "SET hand_raised_at", "INSERT INTO events")
	if strings.Contains(oh.ArgsOf(ops, "INSERT INTO events"), "ios-carol") {
		t.Fatalf("no member may be told a device id")
	}
	if !announced("space.hand") {
		t.Fatalf("the hand must be announced")
	}
}

func TestHand_withoutASeatThereIsNoHandToRaise(t *testing.T) {
	as("carol", liveSpace, role("MEMBER"), `[]`)
	if out := oh.RunMain(t, main, raise); !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("want NOT_FOUND, got %s", out)
	}
}

func TestHand_aNonMemberHasNoHand(t *testing.T) {
	as("mallory", liveSpace, notMember)
	if out := oh.RunMain(t, main, raise); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN, got %s", out)
	}
}

func TestHand_aHandAlreadyUpIsNotAnnouncedAgain(t *testing.T) {
	as("carol", liveSpace, role("MEMBER"), `[{"seat_key":"k1","raised":1}]`)
	if out := oh.RunMain(t, main, raise); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
}

func TestHand_changingItFasterThanEveryTwoSecondsIsRefused(t *testing.T) {
	as("carol", liveSpace, role("MEMBER"), `[{"seat_key":"k1","raised":0}]`, members)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := oh.RunMain(t, main, raise); !strings.Contains(out, `"RATE_LIMITED"`) {
		t.Fatalf("want RATE_LIMITED, got %s", out)
	}
	if announced("space.hand") {
		t.Fatalf("a refused change must not be announced")
	}
}
