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

// stage is what StageOf reads: seats held, and how many of them are on the stage.
func stage(held, onStage int) string {
	return `[{"held":` + string(rune('0'+held)) + `,"on_stage":` + string(rune('0'+onStage)) + `}]`
}

// heard is what SyncSpaceMedia reads after a change: for the audio, twice
// (set, then check), no mute on record and the stage as it now is; for the
// video, twice, the camera decision on record (none) and the stage.
func heard(held, onStage int) []string {
	return []string{`[]`, stage(held, onStage), `[]`, stage(held, onStage),
		`[]`, stage(held, onStage), `[]`, stage(held, onStage)}
}

func with(q []string, more ...string) []string { return append(q, more...) }

func others(n int) string { return `[{"n":` + string(rune('0'+n)) + `}]` }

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

func written(s string) bool {
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, s) {
			return true
		}
	}
	return false
}

func run(t *testing.T, body string) string { return oh.RunMain(t, main, body) }

func TestStage_onlyAModeratorChangesIt(t *testing.T) {
	as("bob", liveSpace, role("MEMBER"))
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN, got %s", out)
	}
}

func TestStage_theHostIsNotMoved(t *testing.T) {
	as("bob", liveSpace, role("ADMIN"))
	if out := run(t, `{"space_id":"sp1","target_user_id":"alice","on_stage":false}`); !strings.Contains(out, `"VALIDATION_FAILED"`) {
		t.Fatalf("want VALIDATION_FAILED, got %s", out)
	}
}

func TestStage_theHostBringsSomeoneUpAndEveryoneHears(t *testing.T) {
	as("alice", with([]string{liveSpace, role("OWNER"), stage(2, 0), members}, heard(2, 2)...)...)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"on_stage":true`) || strings.Contains(out, "deduped") {
		t.Fatalf("want carol up, got %s", out)
	}
	if !announced("space.stage") {
		t.Fatalf("the change must be announced")
	}
	// Held on every seat of theirs, with the cap in the same statement.
	if !written("SET on_stage_at = ?, stage_changed_at = ?") || !written("COUNT(DISTINCT user_id)") {
		t.Fatalf("the stage and its cap must be written together, got %v", oh.Host.TxOps)
	}
	// Brought up, their raised hand comes down in the same write.
	if !written("hand_raised_at = NULL, hand_changed_at = ?") {
		t.Fatalf("the hand must come down with the stage, got %v", oh.Host.TxOps)
	}
	// Announced only if THIS change landed: the time AND the state it wrote.
	if !written("stage_changed_at = ? AND on_stage_at = ?") {
		t.Fatalf("the guard must name the state written, got %v", oh.Host.TxOps)
	}
	// MUTATION: no SFU step — brought up, carol speaks into a room that does
	// not forward her, or opens a camera nobody sees.
	if w := oh.Host.WebRTC; len(w) != 2 || w[0].Op != "mute" || w[0].User != "carol" || w[0].Muted ||
		w[1].Op != "mute_video" || w[1].Muted {
		t.Fatalf("the SFU forwards carol on the stage, heard and seen: %+v", w)
	}
}

func TestStage_takingSomeoneDownSaysOffNotAbsent(t *testing.T) {
	as("alice", with([]string{liveSpace, role("OWNER"), stage(1, 1), members}, heard(1, 0)...)...)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":false}`); !strings.Contains(out, `"on_stage":false`) {
		t.Fatalf("want carol down, got %s", out)
	}
	if !written(`\"on_stage_at\":null`) && !written(`"on_stage_at":null`) {
		t.Fatalf("the event must carry on_stage_at null, got %v", oh.Host.TxOps)
	}
	if !written("stage_changed_at = ? AND on_stage_at IS NULL") {
		t.Fatalf("the guard must name the state written, got %v", oh.Host.TxOps)
	}
	// MUTATION: no SFU step — taken down, a modified client goes on being
	// heard; or its video not stopped — it goes on being seen.
	if w := oh.Host.WebRTC; len(w) != 2 || !w[0].Muted || w[1].Op != "mute_video" || !w[1].Muted {
		t.Fatalf("the SFU stops carol off the stage: %+v", w)
	}
}

func TestStage_aChangeAlreadyMadeIsNotAnnouncedAgain(t *testing.T) {
	as("alice", with([]string{liveSpace, role("OWNER"), stage(1, 1)}, heard(1, 1)...)...)
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
	if announced("space.stage") || len(oh.Host.TxOps) > 0 {
		t.Fatalf("nothing to write or announce")
	}
	// MUTATION: dedup answers without the SFU — a change whose SFU step
	// failed is never carried out.
	if w := oh.Host.WebRTC; len(w) != 2 || w[0].Muted || w[1].Muted {
		t.Fatalf("the SFU told again: %+v", w)
	}
}

func TestStage_theSFURefusing_isSaid_retryable(t *testing.T) {
	as("alice", with([]string{liveSpace, role("OWNER"), stage(2, 0), members}, heard(2, 2)...)...)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.RejectWebRTC = true
	out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`)
	if !strings.Contains(out, `"SERVICE_UNAVAILABLE"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("want SERVICE_UNAVAILABLE retryable, got %s", out)
	}
}

func TestStage_aMutedPersonBroughtUp_staysUnheard(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), stage(1, 0), members, `[{"muted":1}]`, `[{"muted":1}]`, `[]`, stage(1, 1), `[]`, stage(1, 1))
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, got %s", out)
	}
	// MUTATION: the stage overrides the moderator's mute.
	if w := oh.Host.WebRTC; len(w) != 2 || !w[0].Muted {
		t.Fatalf("a moderator's mute holds on the stage: %+v", w)
	}
	// MUTATION: the microphone's mute stops the camera too.
	if w := oh.Host.WebRTC; w[1].Op != "mute_video" || w[1].Muted {
		t.Fatalf("seen on the stage, whatever the microphone: %+v", w)
	}
}

// A moderator's camera-off holds over the stage, as the microphone's
// mute does — bringing a person up does not give back a camera a moderator
// turned off, and nothing here clears the decision.
func TestStage_aPersonWhoseCameraIsOff_broughtUp_staysUnseen_feat1023(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), stage(1, 0), members,
		`[]`, stage(1, 1), `[]`, stage(1, 1), // audio: set, check
		`[{"muted":1}]`, `[{"muted":1}]`) // video: the decision settles it, set and check
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, got %s", out)
	}
	// MUTATION: the stage overrides the camera decision — a person a moderator
	// turned off is seen as soon as they are brought up.
	if w := oh.Host.WebRTC; len(w) != 2 || w[0].Op != "mute" || w[0].Muted || w[1].Op != "mute_video" || !w[1].Muted {
		t.Fatalf("heard on the stage, not seen: %+v", w)
	}
	// MUTATION: the stage change clears the decision — leaving the stage and
	// coming back would hand the camera back.
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "space_video_mutes") {
			t.Fatalf("a stage change does not touch the camera decision: %s", op)
		}
	}
}

func TestStage_someoneNotInTheSpaceIsNotFound(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), stage(0, 0))
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("want NOT_FOUND, got %s", out)
	}
}

func TestStage_aFullStageSaysSo(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), stage(1, 0), members, liveSpace, stage(1, 0), others(3))
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"STAGE_FULL"`) {
		t.Fatalf("want STAGE_FULL, got %s", out)
	}
	if announced("space.stage") {
		t.Fatalf("a refused change must not be announced")
	}
}

func TestStage_aChangeTooSoonIsRefusedNotReportedDone(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), stage(1, 0), members, liveSpace, stage(1, 0), others(1))
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"RATE_LIMITED"`) {
		t.Fatalf("want RATE_LIMITED, got %s", out)
	}
}

func TestStage_anotherModeratorsSameChangeIsDone(t *testing.T) {
	as("alice", with([]string{liveSpace, role("OWNER"), stage(1, 0), members, liveSpace, stage(1, 1), others(1)}, heard(1, 1)...)...)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
}

func TestStage_aSpaceThatEndedMeanwhileSaysSo(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), stage(1, 0), members, endedSpace, stage(0, 0), others(0))
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"SPACE_ENDED"`) {
		t.Fatalf("want SPACE_ENDED, got %s", out)
	}
}

func TestStage_aReadThatFailsIsNotNotFound(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), "ERR")
	if out := run(t, `{"space_id":"sp1","target_user_id":"carol","on_stage":true}`); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("want STORAGE_ERROR, got %s", out)
	}
}
