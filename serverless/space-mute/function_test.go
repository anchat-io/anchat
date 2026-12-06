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

const mute = `{"space_id":"sp1","target_user_id":"carol","kind":"mic","muted":true}`
const unmute = `{"space_id":"sp1","target_user_id":"carol","kind":"mic","muted":false}`

// The camera's decisions: the same people, the other kind.
const cameraOff = `{"space_id":"sp1","target_user_id":"carol","kind":"camera","muted":true}`
const cameraOn = `{"space_id":"sp1","target_user_id":"carol","kind":"camera","muted":false}`

// What the mute on record and the stage read as, in the order space-mute and
// SyncSpaceAudio read them (SyncSpaceAudio reads twice: to set the SFU, then
// to check what it set).
const notMuted = `[]`
const isMuted = `[{"muted":1}]`
const listening = `[{"held":1,"on_stage":0}]`
const speaking = `[{"held":1,"on_stage":1}]`
const away = `[{"held":0,"on_stage":0}]`

// sfu is what the SFU was told, in order.
func sfu() []oh.WebRTCCall { return oh.Host.WebRTC }

func TestMute_theDecisionIsSaid(t *testing.T) {
	as("alice")
	if out := oh.RunMain(t, main, `{"space_id":"sp1","target_user_id":"carol","kind":"mic"}`); !strings.Contains(out, `"VALIDATION_FAILED"`) {
		// MUTATION: a missing `muted` read as false — an old client's mute
		// lifts the mute it meant to set.
		t.Fatalf("want VALIDATION_FAILED, got %s", out)
	}
}

func TestMute_onlyTheHostMutesTheHost(t *testing.T) {
	for _, req := range []string{
		`{"space_id":"sp1","target_user_id":"alice","kind":"mic","muted":true}`,
		`{"space_id":"sp1","target_user_id":"alice","kind":"mic","muted":false}`,
	} {
		as("bob", liveSpace, role("ADMIN"))
		if out := oh.RunMain(t, main, req); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
			t.Fatalf("want AUTH_FORBIDDEN, got %s", out)
		}
	}
}

func TestMute_aMemberWhoDoesNotModerateIsRefused(t *testing.T) {
	as("bob", liveSpace, role("MEMBER"))
	if out := oh.RunMain(t, main, mute); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN, got %s", out)
	}
	if len(sfu()) != 0 {
		t.Fatalf("the SFU told nothing: %+v", sfu())
	}
}

// The mute holds at the SFU: it is recorded, announced, and
// the SFU stops forwarding the person's audio.
func TestMute_theHostMutesAParticipant_theSFUStopsTheirAudio_andEveryoneHears(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), notMuted, speaking, members, isMuted, isMuted)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, mute)
	if !strings.Contains(out, `"user_id":"carol"`) || !strings.Contains(out, `"muted":true`) || strings.Contains(out, "deduped") {
		t.Fatalf("want carol muted, got %s", out)
	}
	if !announced("space.muted") {
		t.Fatalf("the mute must be announced")
	}
	// MUTATION: no SFU step — a modified client goes on being heard.
	if c := sfu(); len(c) != 1 || c[0].Op != "mute" || c[0].User != "carol" || c[0].Room != "sp1" || !c[0].Muted {
		t.Fatalf("the SFU stops carol's audio: %+v", c)
	}
	if !strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "space_mutes") {
		t.Fatalf("the decision is recorded: %v", oh.Host.TxOps)
	}
}

// Lifting the mute gives back what the Space allows, nothing more.
func TestMute_liftingIt_givesBackOnlyWhatTheSpaceAllows(t *testing.T) {
	for _, c := range []struct {
		name  string
		stage string
		muted bool
	}{
		{"on the stage: heard again", speaking, false},
		{"a listener: still not heard", listening, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			as("alice", liveSpace, role("OWNER"), isMuted, c.stage, members, notMuted, c.stage, notMuted, c.stage)
			oh.Host.TxResults = []string{oh.TxAuto}
			out := oh.RunMain(t, main, unmute)
			if !strings.Contains(out, `"muted":false`) {
				t.Fatalf("want the mute lifted, got %s", out)
			}
			// MUTATION: the SFU unmuted outright — a listener unmuted by a
			// moderator speaks over the stage.
			if w := sfu(); len(w) != 1 || w[0].Op != "mute" || w[0].Muted != c.muted {
				t.Fatalf("the SFU holds what the Space allows: %+v", w)
			}
		})
	}
}

// A decision already on record changes nothing and announces nothing, but the
// SFU is told again: the retry of a decision whose SFU step failed lands here.
func TestMute_aDecisionAlreadyOnRecord_isDeduped_andTheSFUToldAgain(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), isMuted, isMuted, isMuted)
	out := oh.RunMain(t, main, mute)
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
	if announced("space.muted") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing written, nothing announced")
	}
	// MUTATION: dedup answers without the SFU — a mute whose SFU step failed
	// is never enforced.
	if c := sfu(); len(c) != 1 || !c[0].Muted {
		t.Fatalf("the SFU told again: %+v", c)
	}
}

func TestMute_theSFURefusing_isSaid_retryable(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), notMuted, listening, members, isMuted)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.RejectWebRTC = true
	out := oh.RunMain(t, main, mute)
	// MUTATION: answered ok — the moderator sees a mute the SFU never took,
	// and nothing sends it again.
	if !strings.Contains(out, `"SERVICE_UNAVAILABLE"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("want SERVICE_UNAVAILABLE retryable, got %s", out)
	}
}

func TestMute_aChangeWithinASecondIsRefusedNotReportedDone(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), isMuted, listening, members, isMuted)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := oh.RunMain(t, main, unmute); !strings.Contains(out, `"RATE_LIMITED"`) {
		t.Fatalf("want RATE_LIMITED, got %s", out)
	}
	if announced("space.muted") || len(sfu()) != 0 {
		t.Fatalf("a throttled change is not announced, not sent to the SFU")
	}
}

func TestMute_anotherModeratorsIdenticalDecisionFirst_isDeduped(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), notMuted, listening, members, isMuted, isMuted, isMuted)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	out := oh.RunMain(t, main, mute)
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
	if c := sfu(); len(c) != 1 || !c[0].Muted {
		t.Fatalf("the SFU told: %+v", c)
	}
}

func TestMute_someoneNotInTheSpaceIsNotFound(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), notMuted, away)
	if out := oh.RunMain(t, main, mute); !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("want NOT_FOUND, got %s", out)
	}
}

func TestMute_anEndedSpaceSaysSo(t *testing.T) {
	as("alice", endedSpace, role("OWNER"))
	if out := oh.RunMain(t, main, mute); !strings.Contains(out, `"SPACE_ENDED"`) {
		t.Fatalf("want SPACE_ENDED, got %s", out)
	}
}

// A stage change landing between SyncSpaceAudio's read and its set: the check
// sees it and the SFU is set again.
func TestMute_aChangeLandingWhileTheSFUIsSet_isCaughtByTheCheck(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), isMuted, speaking, members, notMuted, listening, notMuted, speaking, notMuted, speaking)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, unmute); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, got %s", out)
	}
	// MUTATION: no check after the set — a person taken up to the stage while
	// their mute was lifted stays unheard (or the reverse: heard off it).
	w := sfu()
	if len(w) != 2 || !w[0].Muted || w[1].Muted {
		t.Fatalf("set from the first read, then corrected: %+v", w)
	}
}

// ---------------------------------------------------------------------------
// A moderator's camera-off holds like the mute.
// ---------------------------------------------------------------------------

// The kind is said. An absent one is never read as the microphone: an old
// client's request would lift (or set) a decision it did not mean.
func TestMute_theKindIsSaid_feat1023(t *testing.T) {
	for _, req := range []string{
		`{"space_id":"sp1","target_user_id":"carol","muted":true}`,
		`{"space_id":"sp1","target_user_id":"carol","kind":"","muted":true}`,
		`{"space_id":"sp1","target_user_id":"carol","kind":"video","muted":true}`,
		`{"space_id":"sp1","target_user_id":"carol","kind":"MIC","muted":true}`,
	} {
		as("alice")
		// MUTATION: a missing kind defaulting to "mic".
		if out := oh.RunMain(t, main, req); !strings.Contains(out, `"VALIDATION_FAILED"`) {
			t.Fatalf("%s: want VALIDATION_FAILED, got %s", req, out)
		}
		if len(oh.Host.Queries) != 0 || len(sfu()) != 0 {
			t.Fatalf("nothing read, nothing told to the SFU")
		}
	}
}

// The camera decision is recorded in its own table, announced as its own
// event, and held at the SFU as a video mute: a modified client goes on
// publishing, and nothing is forwarded.
func TestMute_aModeratorTurnsACameraOff_theSFUStopsTheirVideoOnly_andEveryoneHears_feat1023(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), notMuted, speaking, members, isMuted, isMuted)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, cameraOff)
	if !strings.Contains(out, `"user_id":"carol"`) || !strings.Contains(out, `"kind":"camera"`) ||
		!strings.Contains(out, `"muted":true`) || strings.Contains(out, "deduped") {
		t.Fatalf("want carol's camera off, got %s", out)
	}
	// MUTATION: the camera announced as the microphone's event — every device
	// closes carol's microphone and says she was muted.
	if !announced("space.video_muted") || announced("space.muted") {
		t.Fatalf("the camera decision is its own event")
	}
	// MUTATION: webrtc_mute for the camera — carol's audio stops and her video
	// goes on.
	if c := sfu(); len(c) != 1 || c[0].Op != "mute_video" || c[0].User != "carol" || c[0].Room != "sp1" || !c[0].Muted {
		t.Fatalf("the SFU stops carol's video: %+v", c)
	}
	ops := strings.Join(oh.Host.TxOps, "\n")
	// MUTATION: the decision written to the microphone's table.
	if !strings.Contains(ops, "INSERT INTO space_video_mutes") || strings.Contains(ops, "INSERT INTO space_mutes") {
		t.Fatalf("recorded in the camera's table alone: %v", oh.Host.TxOps)
	}
	// The guard says THIS call's camera write landed — not the microphone's row.
	if !strings.Contains(ops, "FROM space_video_mutes") || strings.Contains(ops, "FROM space_mutes") {
		t.Fatalf("the guard reads the camera's table: %v", oh.Host.TxOps)
	}
}

func TestMute_aGroupAdminMayTurnACameraOff_aMemberMayNot_feat1023(t *testing.T) {
	as("bob", liveSpace, role("ADMIN"), notMuted, speaking, members, isMuted, isMuted)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, cameraOff); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("an admin turns a camera off, got %s", out)
	}
	as("bob", liveSpace, role("MEMBER"))
	if out := oh.RunMain(t, main, cameraOff); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN, got %s", out)
	}
	if len(sfu()) != 0 {
		t.Fatalf("the SFU told nothing: %+v", sfu())
	}
}

// The host's camera is the host's own: no moderator decides it, and neither
// does the host (a lock only they could lift).
func TestMute_theHostsCameraTakesNoDecision_feat1023(t *testing.T) {
	for _, c := range []struct{ caller, role string }{{"bob", "ADMIN"}, {"alice", "OWNER"}} {
		for _, muted := range []string{"true", "false"} {
			as(c.caller, liveSpace, role(c.role))
			req := `{"space_id":"sp1","target_user_id":"alice","kind":"camera","muted":` + muted + `}`
			// MUTATION: the mic's host rule reused — the host mutes their own
			// camera, and the SFU hides the host from their Space.
			if out := oh.RunMain(t, main, req); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
				t.Fatalf("%s turning the host's camera %s: want AUTH_FORBIDDEN, got %s", c.caller, muted, out)
			}
			if len(sfu()) != 0 || len(oh.Host.TxOps) != 0 {
				t.Fatalf("nothing written, nothing told to the SFU")
			}
		}
	}
}

// Lifting the decision gives back what the Space allows: the stage is seen
// again, a listener is not.
func TestMute_liftingACameraDecision_givesBackOnlyWhatTheSpaceAllows_feat1023(t *testing.T) {
	for _, c := range []struct {
		name  string
		stage string
		hide  bool
	}{
		{"on the stage: seen again", speaking, false},
		{"a listener: still not seen", listening, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			as("alice", liveSpace, role("OWNER"), isMuted, c.stage, members,
				notMuted, c.stage, notMuted, c.stage)
			oh.Host.TxResults = []string{oh.TxAuto}
			out := oh.RunMain(t, main, cameraOn)
			if !strings.Contains(out, `"muted":false`) || !strings.Contains(out, `"kind":"camera"`) {
				t.Fatalf("want the decision lifted, got %s", out)
			}
			// MUTATION: the SFU resumed outright — a listener a moderator
			// turned off publishes to the room.
			if w := sfu(); len(w) != 1 || w[0].Op != "mute_video" || w[0].Muted != c.hide {
				t.Fatalf("the SFU holds what the Space allows: %+v", w)
			}
		})
	}
}

// A mute of the microphone is not a decision on the camera: the two are read,
// recorded and deduped apart.
func TestMute_theMicrophoneAndTheCameraAreDecidedApart_feat1023(t *testing.T) {
	// The microphone is muted; a camera-off is NOT already so.
	as("alice", liveSpace, role("OWNER"), notMuted, speaking, members, isMuted, isMuted)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, cameraOff)
	// MUTATION: the camera request read the microphone's table — deduped on a
	// mute that is not a camera decision, and the camera is never turned off.
	if strings.Contains(out, "deduped") || !announced("space.video_muted") {
		t.Fatalf("a camera decision of its own: %s", out)
	}
	if q := oh.Host.Queries[len(oh.Host.Queries)-1].Query; strings.Contains(q, "space_mutes") {
		t.Fatalf("the camera path never reads the microphone's table: %s", q)
	}
}

func TestMute_aCameraDecisionAlreadyOnRecord_isDeduped_andTheSFUToldAgain_feat1023(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), isMuted, isMuted, isMuted)
	out := oh.RunMain(t, main, cameraOff)
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
	if announced("space.video_muted") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing written, nothing announced")
	}
	// MUTATION: dedup answers without the SFU — a camera-off whose SFU step
	// failed is never enforced.
	if c := sfu(); len(c) != 1 || c[0].Op != "mute_video" || !c[0].Muted {
		t.Fatalf("the SFU told again: %+v", c)
	}
}

func TestMute_theSFURefusingACameraOff_isSaid_retryable_feat1023(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), notMuted, listening, members, isMuted)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.RejectWebRTC = true
	out := oh.RunMain(t, main, cameraOff)
	// MUTATION: answered ok — the moderator sees a camera-off the SFU never took.
	if !strings.Contains(out, `"SERVICE_UNAVAILABLE"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("want SERVICE_UNAVAILABLE retryable, got %s", out)
	}
}

func TestMute_aCameraChangeWithinASecondIsRefused_andAnotherModeratorsIdenticalOneIsDeduped_feat1023(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), isMuted, listening, members, isMuted)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := oh.RunMain(t, main, cameraOn); !strings.Contains(out, `"RATE_LIMITED"`) {
		t.Fatalf("want RATE_LIMITED, got %s", out)
	}
	if announced("space.video_muted") || len(sfu()) != 0 {
		t.Fatalf("a throttled change is not announced, not sent to the SFU")
	}

	as("alice", liveSpace, role("OWNER"), notMuted, listening, members, isMuted, isMuted, isMuted)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := oh.RunMain(t, main, cameraOff); !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want deduped, got %s", out)
	}
	if c := sfu(); len(c) != 1 || !c[0].Muted {
		t.Fatalf("the SFU told: %+v", c)
	}
}

func TestMute_aCameraDecisionOnSomeoneNotInTheSpaceIsNotFound_feat1023(t *testing.T) {
	as("alice", liveSpace, role("OWNER"), notMuted, away)
	if out := oh.RunMain(t, main, cameraOff); !strings.Contains(out, `"NOT_FOUND"`) {
		t.Fatalf("want NOT_FOUND, got %s", out)
	}
}

func TestMute_aCameraDecisionInAnEndedSpaceSaysSo_feat1023(t *testing.T) {
	as("alice", endedSpace, role("OWNER"))
	if out := oh.RunMain(t, main, cameraOff); !strings.Contains(out, `"SPACE_ENDED"`) {
		t.Fatalf("want SPACE_ENDED, got %s", out)
	}
}
