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

const spaceID = "5b3f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b"
const startReq = `{"space_id":"` + spaceID + `","conversation_id":"g1"}`

func tier(t string) []string {
	subs := `{"rows":[]}`
	if t != "FREE" {
		subs = `{"rows":[{"tier":"` + t + `"}]}`
	}
	return []string{`{"rows":[{"username":"alice","display_name":"","preferences":""}]}`, subs}
}

func host(t string, then ...string) []string {
	q := append([]string{role("OWNER")}, tier(t)...)
	return append(q, then...)
}

func TestStart_aSpaceIdMustBeAUUID(t *testing.T) {
	as("alice")
	if out := oh.RunMain(t, main, `{"space_id":"../x","conversation_id":"g1"}`); !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("want VALIDATION_FAILED, got %s", out)
	}
}

func TestStart_onlyTheOwnerOrAnAdminStarts(t *testing.T) {
	as("bob", role("MEMBER"))
	if out := oh.RunMain(t, main, startReq); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("a member must not start a Space, got %s", out)
	}
}

// Spaces exist only in public groups. A private group is not on the
// server (migration 0212: no conversation row, no participant row, triggers refuse
// both), so its id reads as no membership and the start is refused before anything
// is read or written.
func TestStart_whenThePrivateGroupIsNotOnTheServer_thenRefused(t *testing.T) {
	as("alice", notMember)
	if out := oh.RunMain(t, main, startReq); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("a group the server does not hold must not get a Space, got %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing may be written, wrote %v", oh.Host.TxOps)
	}
}

func TestStart_aFreeHostIsSentToUpgrade(t *testing.T) {
	as("alice", host("FREE")...)
	if out := oh.RunMain(t, main, startReq); !strings.Contains(out, `"TIER_GATE"`) {
		t.Fatalf("FREE must not host, got %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing may be written, wrote %v", oh.Host.TxOps)
	}
}

func TestStart_namesTheSpaceAlreadyLiveInTheGroup(t *testing.T) {
	as("alice", host("PREMIUM", `[]`, `[{"space_id":"sp-live"}]`, strings.Replace(liveSpace, "sp1", "sp-live", 1))...)
	out := oh.RunMain(t, main, startReq)
	if !strings.Contains(out, `"SPACE_LIVE"`) || !strings.Contains(out, `"sp-live"`) {
		t.Fatalf("want SPACE_LIVE naming the live one, got %s", out)
	}
}

// The refusal names the live Space's host, so a host who starts
// again while their own Space is live (the first start landed, its answer was
// lost) can tell it from another admin's.
func TestStart_theRefusalNamesTheHostOfTheLiveSpace(t *testing.T) {
	for _, hostOfLive := range []string{"alice", "bob"} {
		live := strings.Replace(strings.Replace(liveSpace, "sp1", "sp-live", 1), `"host_user_id":"alice"`, `"host_user_id":"`+hostOfLive+`"`, 1)
		as("alice", host("PREMIUM", `[]`, `[{"space_id":"sp-live"}]`, live)...)
		out := oh.RunMain(t, main, startReq)
		if !strings.Contains(out, `"SPACE_LIVE"`) ||
			!strings.Contains(out, `"host_user_id":"`+hostOfLive+`"`) ||
			!strings.Contains(out, `"space_id":"sp-live"`) {
			t.Fatalf("want SPACE_LIVE naming sp-live and its host %s, got %s", hostOfLive, out)
		}
	}
}

func TestStart_aRetryThatOverlapsItsOwnStartIsTheSameSpace(t *testing.T) {
	own := strings.Replace(liveSpace, "sp1", spaceID, 1)
	as("alice", host("PREMIUM", `[]`, `[{"space_id":"`+spaceID+`"}]`, own)...)
	if out := oh.RunMain(t, main, startReq); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want the caller's own Space, deduped, got %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing may be written")
	}
}

func TestStart_aFailedReadIsNotReadAsNoSpace(t *testing.T) {
	as("alice", host("PREMIUM")...) // the Space read finds the queue empty: a failed host call
	if out := oh.RunMain(t, main, startReq); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("want STORAGE_ERROR, got %s", out)
	}
}

func TestStart_premiumOpensFourSeatsForSixtyMinutesAndTellsEveryMember(t *testing.T) {
	as("alice", host("PREMIUM", `[]`, `[]`, members)...)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, startReq)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"max_participants":4`) {
		t.Fatalf("want ok with 4 seats, got %s", out)
	}
	if strings.Contains(out, `"ends_at":null`) {
		t.Fatalf("a Premium Space ends, got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO spaces", "INSERT INTO events")
	// The history of a Space is each device's own. MUTATION: a
	// server history row back — a table migration 0247 dropped.
	if sqlOf(ops, "call_history") != "" {
		t.Fatalf("no server history row")
	}
	if got := oh.ArgsOf(ops, "INSERT INTO events"); !strings.Contains(got, "user/alice/feed") || !strings.Contains(got, "user/carol/feed") {
		t.Fatalf("every member's feed must hear it, got %s", got)
	}
	if !announced("space.started") {
		t.Fatalf("the feeds must be woken, publishes were %v", oh.Host.Publishes)
	}
}

func TestStart_vipHasAHundredSeatsAndNoEnd(t *testing.T) {
	as("alice", host("VIP", `[]`, `[]`, members)...)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, startReq)
	if !strings.Contains(out, `"max_participants":100`) || !strings.Contains(out, `"ends_at":null`) {
		t.Fatalf("VIP has 100 seats and no end, got %s", out)
	}
}

func TestStart_theMembersReadFailingWritesNothing(t *testing.T) {
	as("alice", host("PREMIUM", `[]`, `[]`)...) // members read: queue empty = failed
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, startReq); !strings.Contains(out, `"ok":false`) {
		t.Fatalf("a Space nobody would hear of must not start, got %s", out)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing may be written")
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

func TestStart_aSpacePastItsLimitIsEndedAndTheNewOneStarts(t *testing.T) {
	// The old one ends, its room cleared of nobody (`[]`), then the new one.
	as("alice", host("PREMIUM", `[]`, `[{"space_id":"sp1"}]`, expiredSpace, members, `[]`, members)...)
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	if out := oh.RunMain(t, main, startReq); !strings.Contains(out, `"ok":true`) || strings.Contains(out, "deduped") {
		t.Fatalf("want a new Space, got %s", out)
	}
	if len(oh.Host.TxOps) != 2 || !strings.Contains(oh.Host.TxOps[0], "TIME_LIMIT") ||
		!strings.Contains(oh.Host.TxOps[1], "INSERT INTO spaces") {
		t.Fatalf("want the old one ended at its limit, then the new one, got %v", oh.Host.TxOps)
	}
}

func TestStart_wakesThePushForTheSpaceItStarted(t *testing.T) {
	as("alice", host("PREMIUM", `[]`, `[]`, members, `[{"next_seq":7}]`)...)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.RowsAffected = 1 // the push topic's seq allocation
	if out := oh.RunMain(t, main, startReq); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, got %s", out)
	}
	var wake string
	for _, p := range oh.Host.Publishes {
		if p.Topic == "spaces:push" {
			wake = p.Data
		}
	}
	if !strings.Contains(wake, `"space.started"`) || !strings.Contains(wake, spaceID) {
		t.Fatalf("want a space.started wake on spaces:push naming the Space, got %q", wake)
	}
}
