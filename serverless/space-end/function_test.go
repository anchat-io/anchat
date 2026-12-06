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

func TestEnd_aMemberWhoIsNotTheHostCannotEndIt(t *testing.T) {
	as("bob", liveSpace, role("MEMBER"))
	if out := oh.RunMain(t, main, `{"space_id":"sp1"}`); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN, got %s", out)
	}
}

func TestEnd_aHostWhoLeftTheGroupCannotEndIt(t *testing.T) {
	as("alice", liveSpace, notMember)
	if out := oh.RunMain(t, main, `{"space_id":"sp1"}`); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN, got %s", out)
	}
}

func TestEnd_theHostEndsItForEveryone(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), members)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, `{"space_id":"sp1"}`); !strings.Contains(out, `"ended":true`) {
		t.Fatalf("want ended, got %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE spaces SET ended_at", "UPDATE space_participants SET left_at", "on_stage_at = NULL")
	if !strings.Contains(oh.ArgsOf(ops, "UPDATE spaces"), "HOST") || !announced("space.ended") {
		t.Fatalf("want a HOST end announced, got %s", oh.ArgsOf(ops, "UPDATE spaces"))
	}
	// No server history row to close.
	if sqlOf(ops, "call_history") != "" {
		t.Fatalf("no server history row")
	}
}

func TestEnd_anAdminEndsSomeoneElsesSpace(t *testing.T) {
	as("bob", liveSpace, role("ADMIN"), members)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, `{"space_id":"sp1"}`)
	ops := oh.CommitWith(t, "UPDATE spaces SET ended_at")
	if !strings.Contains(oh.ArgsOf(ops, "UPDATE spaces"), "ADMIN") {
		t.Fatalf("want an ADMIN end")
	}
}

func TestEnd_anEndedSpaceIsAlreadyEnded(t *testing.T) {
	as("alice", endedSpace, role("OWNER"))
	if out := oh.RunMain(t, main, `{"space_id":"sp1"}`); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
}

func sqlOf(ops []oh.TxOp, fragment string) string {
	for _, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			return op.SQL
		}
	}
	return ""
}

// expiredSpace is past its limit and not yet ended by space-reap.
const expiredSpace = `[{"space_id":"sp1","conversation_id":"g1","host_user_id":"alice","host_tier":"PREMIUM","max_participants":4,"started_at":"2026-09-30T20:00:00.000Z","ends_at":"2026-09-30T21:00:00.000Z","ended_at":"","live":0}]`

func TestEnd_aSpacePastItsLimitEndedAtTheLimitNotByTheCaller(t *testing.T) {
	as("alice", expiredSpace, role("OWNER"), members)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, `{"space_id":"sp1"}`); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
	args := oh.ArgsOf(oh.CommitWith(t, "UPDATE spaces SET ended_at"), "UPDATE spaces")
	if !strings.Contains(args, "TIME_LIMIT") || !strings.Contains(args, "2026-09-30T21:00:00.000Z") {
		t.Fatalf("want TIME_LIMIT at ends_at, got %s", args)
	}
}

func TestEnd_aMembershipReadThatFailsIsNotARefusal(t *testing.T) {
	as("alice", liveSpace) // the role read finds the queue empty: a failed host call
	if out := oh.RunMain(t, main, `{"space_id":"sp1"}`); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("want STORAGE_ERROR, got %s", out)
	}
}
