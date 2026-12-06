//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var sfuSpace = Space{SpaceID: "s-1", ConversationID: "g-1", HostUserID: "host-1",
	StartedAt: "2026-10-23T10:00:00.000Z", EndsAt: "2026-10-23T11:00:00.000Z"}

func TestSpaceAudible_theHostAndTheStage_unlessMuted(t *testing.T) {
	for _, c := range []struct {
		name    string
		user    string
		reads   []string
		audible bool
	}{
		{"the host", "host-1", []string{`[]`}, true},
		{"the host, muted", "host-1", []string{`[{"muted":1}]`}, false},
		{"the stage", "u-a", []string{`[]`, `[{"held":1,"on_stage":1}]`}, true},
		{"a listener", "u-a", []string{`[]`, `[{"held":1,"on_stage":0}]`}, false},
		{"the stage, muted", "u-a", []string{`[{"muted":1}]`}, false},
		// MUTATION: a lifted mute read as a mute — the stage stays unheard.
		{"the stage, a mute lifted", "u-a", []string{`[{"muted":0}]`, `[{"held":1,"on_stage":1}]`}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			ResetHost()
			Host.QueryResults = c.reads
			audible, ok := SpaceAudible(sfuSpace, c.user)
			if !ok || audible != c.audible {
				t.Fatalf("audible=%t ok=%t, want %t", audible, ok, c.audible)
			}
		})
	}
}

func TestSpaceAudible_aReadThatFails_isNotSilence(t *testing.T) {
	ResetHost()
	// MUTATION: a failed read answered "not heard" — a mute the SFU is told
	// on no evidence, as if it were a decision.
	if _, ok := SpaceAudible(sfuSpace, "u-a"); ok {
		t.Fatal("a failed read is said")
	}
	ResetHost()
	Host.QueryResults = []string{`[]`}
	if _, ok := SpaceAudible(sfuSpace, "u-a"); ok {
		t.Fatal("a failed stage read is said")
	}
}

func TestSyncSpaceAudio_setsThenChecks_andCorrectsARace(t *testing.T) {
	ResetHost()
	// Read: a listener. Set muted. Check: on the stage now (a stage change
	// landed in between). Set heard. Check: agrees.
	Host.QueryResults = []string{`[]`, `[{"held":1,"on_stage":0}]`, `[]`, `[{"held":1,"on_stage":1}]`, `[]`, `[{"held":1,"on_stage":1}]`}
	if err := SyncSpaceAudio(sfuSpace, "u-a"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: no check — the SFU keeps what was true before the race.
	if w := Host.WebRTC; len(w) != 2 || !w[0].Muted || w[1].Muted || w[1].Room != "s-1" || w[1].User != "u-a" {
		t.Fatalf("muted, then heard: %+v", w)
	}

	// A decision that keeps changing under it is said, not chased forever.
	ResetHost()
	Host.QueryResults = []string{`[]`, `[{"held":1,"on_stage":0}]`,
		`[]`, `[{"held":1,"on_stage":1}]`, `[]`, `[{"held":1,"on_stage":0}]`, `[]`, `[{"held":1,"on_stage":1}]`}
	if err := SyncSpaceAudio(sfuSpace, "u-a"); err == nil || len(Host.WebRTC) != spaceMediaRounds {
		t.Fatalf("bounded, and said: err=%v calls=%d", err, len(Host.WebRTC))
	}
}

func TestSyncSpaceAudio_theSFURefusing_isAnError(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"muted":1}]`}
	Host.RejectWebRTC = true
	if err := SyncSpaceAudio(sfuSpace, "u-a"); err == nil {
		t.Fatal("a refused mute is an error")
	}
}

func TestSpaceAdmissionSeconds_toTheLimitAndAMinute_withinTheGatewaysLongest(t *testing.T) {
	at := func(iso string) time.Time { v, _ := time.Parse(time.RFC3339, iso); return v }
	if got := spaceAdmissionSeconds(sfuSpace, at("2026-10-23T10:30:00Z")); got != 1860 {
		t.Fatalf("half an hour and a minute: %d", got)
	}
	// MUTATION: no floor — a Space past its limit, not yet reaped, admits for
	// nothing (or a negative time the gateway refuses).
	if got := spaceAdmissionSeconds(sfuSpace, at("2026-10-23T12:00:00Z")); got != 60 {
		t.Fatalf("past the limit: a minute: %d", got)
	}
	// MUTATION: no cap — a Space with no limit asks for more than the
	// gateway gives, and every join is refused.
	if got := spaceAdmissionSeconds(Space{SpaceID: "s-2"}, at("2026-10-23T10:30:00Z")); got != MaxWebRTCAdmissionSeconds {
		t.Fatalf("no limit: the longest: %d", got)
	}
	far := Space{SpaceID: "s-3", EndsAt: "2026-11-23T10:00:00.000Z"}
	if got := spaceAdmissionSeconds(far, at("2026-10-23T10:30:00Z")); got != MaxWebRTCAdmissionSeconds {
		t.Fatalf("a limit past the longest: the longest: %d", got)
	}
}

func TestSettleRoom_letsGoEachFreedSeatsOwnSession_andRecordsItSettled(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1
	Host.QueryResults = []string{`[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-1"}]`}
	if err := SettleRoom(sfuSpace, "u-a"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the person's kick — their other device, still seated, thrown
	// out of a Space it is in; or no kick while another seat is held — the
	// freed device's session stays in the room.
	if w := Host.WebRTC; len(w) != 1 || w[0].Op != "kick_device" || w[0].Device != "did-1" || w[0].User != "u-a" {
		t.Fatalf("that seat's session, and no other: %+v", w)
	}
	// MUTATION: every owed seat of the person read, or held seats too — a
	// seat held must never be let go here.
	if q := Host.Queries[0].Query; !strings.Contains(q, "left_at IS NOT NULL AND released_at IS NULL") {
		t.Fatalf("only the freed seats still owed: %s", q)
	}
	if len(Host.Executes) != 1 || !strings.Contains(Host.Executes[0].Query, "seat_key = ? AND left_at = ?") ||
		!strings.Contains(Host.Executes[0].Args, `"k1"`) || !strings.Contains(Host.Executes[0].Args, "2026-10-23T10:30:00.000Z") {
		t.Fatalf("k1 recorded settled, by its own left_at: %+v", Host.Executes)
	}

	ResetHost()
	// MUTATION: an unread list read as nothing owed — or as something.
	if err := SettleRoom(sfuSpace, "u-a"); err == nil || len(Host.WebRTC) != 0 || len(Host.Executes) != 0 {
		t.Fatalf("a failed read is said, kicks nobody, records nothing: err=%v %+v", err, Host.WebRTC)
	}

	ResetHost()
	Host.QueryResults = []string{`[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-1"}]`}
	Host.RejectWebRTC = true
	// MUTATION: recorded settled though the kick failed — nothing tries it
	// again, and the device stays in the room with no seat.
	if err := SettleRoom(sfuSpace, "u-a"); err == nil || len(Host.Executes) != 0 {
		t.Fatalf("a kick that failed stays owed: err=%v %+v", err, Host.Executes)
	}
}

func TestSettleRoom_aSeatTakenBeforeTheOwedKickLanded_isAdmittedAgain(t *testing.T) {
	// The read saw k1 freed; the device joined again (its join admitted it)
	// before this kick reached the SFU, which then took it out. The mark,
	// keyed on the left_at read, changes nothing: the seat is read again and,
	// held, its session admitted again.
	ResetHost()
	Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
	Host.RowsAffected = 0
	Host.QueryResults = []string{
		`[{"seat_key":"k1","left_at":"2026-10-23T10:29:00.000Z","session_device_id":"did-1"}]`,
		`[{"device_id":"ios-a","session_device_id":"did-1"}]`,
		// AdmitToSpace: audio and video as the Space says, the same again
		// after the admission, then the seat again.
		`[]`, `[{"held":1,"on_stage":0}]`, `[]`, `[{"held":1,"on_stage":0}]`,
		`[]`, `[{"held":1,"on_stage":0}]`, `[]`, `[{"held":1,"on_stage":0}]`,
		`[{"seat_key":"k1","held":1,"just_left":0,"kicked":0,"session_device_id":"did-1"}]`,
	}
	if err := SettleRoom(sfuSpace, "u-a"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: no second read — a device that sits in the Space is out of
	// its room until it notices and joins again. MUTATION: a bare admit — a
	// leave landing in between leaves it admitted with no seat.
	w := Host.WebRTC
	if len(w) != 2 || w[0].Op != "kick_device" || w[1].Op != "admit_with_mutes" || w[1].Device != "did-1" ||
		!w[1].Muted || !w[1].VideoMuted {
		t.Fatalf("kicked, then admitted again through AdmitToSpace, muted: %+v", w)
	}
	// Freed again instead: nothing to admit.
	ResetHost()
	Host.QueryResults = []string{`[{"seat_key":"k1","left_at":"2026-10-23T10:29:00.000Z","session_device_id":"did-1"}]`, `[]`}
	if err := SettleRoom(sfuSpace, "u-a"); err != nil || len(Host.WebRTC) != 1 {
		t.Fatalf("no seat held: let go only: err=%v %+v", err, Host.WebRTC)
	}
}

func TestSettleRoom_aSeatFromBeforeSessionsWereNamed_isThePersonsToRevoke(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1
	Host.QueryResults = []string{`[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":null}]`}
	if err := SettleRoom(sfuSpace, "u-a"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: a device kick with no device — the host refuses it, and the
	// person's every-device admission stays.
	if w := Host.WebRTC; len(w) != 1 || w[0].Op != "kick" {
		t.Fatalf("the admission it was given was the person's: %+v", w)
	}
}

func TestSpaceMuteOp_theNewestWins_atMostOnceASecond(t *testing.T) {
	op := SpaceMuteOp("s-1", "u-a", true, "2026-10-23T10:00:00.000Z", "host-1")
	sql := op.SQL
	for _, want := range []string{
		"ON CONFLICT(space_id, user_id) DO UPDATE",
		"excluded.changed_at > space_mutes.changed_at",
		"space_mutes.changed_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 seconds')",
	} {
		if !strings.Contains(sql, want) {
			t.Fatalf("missing %q in %s", want, sql)
		}
	}
}

// The camera decision is written under the microphone decision's
// rule, to its own table: a copy of the microphone's statement that still named
// space_mutes would pace and order the camera by the microphone.
func TestSpaceVideoMuteOp_theNewestWins_atMostOnceASecond_inItsOwnTable_feat1023(t *testing.T) {
	op := SpaceVideoMuteOp("s-1", "u-a", true, "2026-10-23T10:00:00.000Z", "host-1")
	sql := op.SQL
	for _, want := range []string{
		"INSERT INTO space_video_mutes",
		"ON CONFLICT(space_id, user_id) DO UPDATE",
		"excluded.changed_at > space_video_mutes.changed_at",
		"space_video_mutes.changed_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 seconds')",
	} {
		if !strings.Contains(sql, want) {
			t.Fatalf("missing %q in %s", want, sql)
		}
	}
	// MUTATION: the microphone's table written for the camera.
	if strings.Contains(strings.ReplaceAll(sql, "space_video_mutes", ""), "space_mutes") {
		t.Fatalf("the camera's own table only: %s", sql)
	}
	// muted=false is stored as 0, true as 1.
	if got := op.Args; len(got) != 5 || got[2] != 1 {
		t.Fatalf("args: %+v", got)
	}
	if off := SpaceVideoMuteOp("s-1", "u-a", false, "t", "host-1"); off.Args[2] != 0 {
		t.Fatalf("lifted is 0: %+v", off.Args)
	}
}

func TestHostVideoMuted_readsTheCameraTable_aFailedReadIsNotNoDecision_feat1023(t *testing.T) {
	for raw, want := range map[string]bool{`[]`: false, `null`: false, `[{"muted":0}]`: false, `[{"muted":1}]`: true} {
		ResetHost()
		Host.QueryResults = []string{raw}
		got, ok := HostVideoMuted("s-1", "u-a")
		if !ok || got != want {
			t.Fatalf("%s: muted=%t ok=%t", raw, got, ok)
		}
		if !strings.Contains(Host.Queries[0].Query, "space_video_mutes") {
			t.Fatalf("the camera's table: %s", Host.Queries[0].Query)
		}
	}
	// MUTATION: a failed read answered "no decision" — a camera a moderator
	// turned off is admitted seen.
	ResetHost()
	if muted, ok := HostVideoMuted("s-1", "u-a"); ok || muted {
		t.Fatalf("a failed read is said: muted=%t ok=%t", muted, ok)
	}
}

// The rule for the camera list: no decision on record is an
// empty list (`[]` on the wire), a read that failed is not a list at all.
func TestSpaceVideoMutesOf_noDecisionOnRecord_isAnEmptyList_aFailedReadIsNot_feat1023(t *testing.T) {
	for _, raw := range []string{`null`, `[]`} {
		ResetHost()
		Host.QueryResults = []string{raw}
		mutes, ok := SpaceVideoMutesOf("s-1")
		// MUTATION: the nil slice returned as read — "video_mutes":null on the wire.
		if !ok || mutes == nil || len(mutes) != 0 {
			t.Fatalf("%s: an empty list, read: %v ok=%t", raw, mutes, ok)
		}
		if b, _ := json.Marshal(mutes); string(b) != `[]` {
			t.Fatalf("%s: on the wire: %s", raw, b)
		}
	}
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"dan","muted":1,"changed_at":"t","by_user_id":"alice"}]`}
	if mutes, ok := SpaceVideoMutesOf("s-1"); !ok || len(mutes) != 1 || mutes[0].UserID != "dan" || mutes[0].Muted != 1 {
		t.Fatalf("every decision on record: %v ok=%t", mutes, ok)
	}
	if !strings.Contains(Host.Queries[0].Query, "space_video_mutes") {
		t.Fatalf("the camera's table: %s", Host.Queries[0].Query)
	}
	ResetHost()
	if mutes, ok := SpaceVideoMutesOf("s-1"); ok || mutes != nil {
		t.Fatalf("a failed read is said, with no list: %v ok=%t", mutes, ok)
	}
}

// A Space's room closes with it: everyone owed a release in
// it — everyone the end freed — is let go once the end has landed, and a kick
// that failed stays owed.
func TestEndSpace_settlesTheRoom_afterTheEndLands(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1
	Host.QueryResults = []string{`[{"user_id":"host-1"}]`, `[{"user_id":"u-a"},{"user_id":"u-b"}]`,
		`[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-a"}]`,
		`[{"seat_key":"k2","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-b"}]`}
	Host.TxResults = []string{TxAuto}
	if _, err := EndSpace(sfuSpace, "HOST", "2026-10-23T10:30:00.000Z"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: no settle — a modified client stays in the room of a Space
	// that ended.
	if w := Host.WebRTC; len(w) != 2 || w[0].Op != "kick_device" || w[0].User != "u-a" || w[0].Device != "did-a" ||
		w[1].User != "u-b" || w[1].Device != "did-b" || w[0].Room != "s-1" {
		t.Fatalf("everyone owed is let go: %+v", w)
	}
	// MUTATION: only the seats the end itself freed — a person whose earlier
	// kick failed stays in the room of a Space that ended.
	var owed SQLCall
	for _, q := range Host.Queries {
		if strings.Contains(q.Query, "DISTINCT user_id") {
			owed = q
		}
	}
	if !strings.Contains(owed.Query, "released_at IS NULL") || strings.Contains(owed.Query, "left_at = ?") {
		t.Fatalf("everyone owed, not only the end's own: %+v", owed)
	}
	if len(Host.Executes) != 2 {
		t.Fatalf("each recorded settled: %+v", Host.Executes)
	}

	// A kick that failed: the end stands, the release stays owed.
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"host-1"}]`, `[{"user_id":"u-a"}]`,
		`[{"seat_key":"k1","left_at":"2026-10-23T10:30:00.000Z","session_device_id":"did-a"}]`}
	Host.TxResults = []string{TxAuto}
	Host.RejectWebRTC = true
	if _, err := EndSpace(sfuSpace, "HOST", "2026-10-23T10:30:00.000Z"); err != nil {
		t.Fatal("the end stands whatever the SFU answers")
	}
	if len(Host.Executes) != 0 {
		t.Fatalf("owed, not recorded: %+v", Host.Executes)
	}

	// An end that did not land lets nobody go.
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"host-1"}]`, `[{"user_id":"u-a"}]`}
	Host.TxResults = []string{TxAutoLost}
	if _, err := EndSpace(sfuSpace, "HOST", "2026-10-23T10:30:00.000Z"); err != nil {
		t.Fatal(err)
	}
	if len(Host.WebRTC) != 0 {
		t.Fatalf("no kick for an end that did not land: %+v", Host.WebRTC)
	}
}

func TestLeaveSeat_aSilentSeatIsFreedOnlyIfStillSilent(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"u-a"}]`}
	Host.TxResults = []string{TxAuto}
	if _, err := LeaveSeat(sfuSpace, "u-a", "k1", "SILENT"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: freed on the old read — a device that answered (a heartbeat,
	// a join that admitted it) loses its seat and keeps its admission.
	if !strings.Contains(strings.Join(Host.TxOps, "\n"), "'now','-90 seconds'") {
		t.Fatalf("still silent when written: %v", Host.TxOps)
	}
	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"u-a"}]`}
	Host.TxResults = []string{TxAuto}
	if _, err := LeaveSeat(sfuSpace, "u-a", "k1", "LEFT"); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.Join(Host.TxOps, "\n"), "'now','-90 seconds'") {
		t.Fatalf("a leave is a leave: %v", Host.TxOps)
	}
}

// The admission states both mutes, and the Space says which.
// Reads, in order: the audio (the mute on record, then the stage unless the
// host), the video (the stage unless the host), the same two again after the
// admission, then this device's seat.
const (
	heldSeatOfDid1 = `[{"seat_key":"k1","held":1,"just_left":0,"kicked":0,"session_device_id":"did-1"}]`
	offStageRow    = `[{"held":1,"on_stage":0}]`
	onStageRow     = `[{"held":1,"on_stage":1}]`
)

func TestAdmitToSpace_isOneCallThatStatesTheMutes_thenTheSeatAgain(t *testing.T) {
	for _, c := range []struct {
		name  string
		user  string
		reads []string
		muted bool
		video bool
	}{
		// A listener is seated with both mutes on.
		{"a listener is seated muted, audio and video", "u-a",
			[]string{`[]`, offStageRow, `[]`, offStageRow, `[]`, offStageRow, `[]`, offStageRow, heldSeatOfDid1}, true, true},
		// A speaker takes the mutes the Space records: none for the stage...
		{"the stage is seated unmuted", "u-a",
			[]string{`[]`, onStageRow, `[]`, onStageRow, `[]`, onStageRow, `[]`, onStageRow, heldSeatOfDid1}, false, false},
		// ... the moderator's mute over the microphone alone, the camera is the stage's...
		{"the stage a moderator muted is seated muted, and seen", "u-a",
			[]string{`[{"muted":1}]`, `[]`, onStageRow, `[{"muted":1}]`, `[]`, onStageRow, heldSeatOfDid1}, true, false},
		// ... and the host is heard and seen unless muted.
		{"the host is seated unmuted", "host-1",
			[]string{`[]`, `[]`, heldSeatOfDid1}, false, false},
		{"the host a moderator muted is seated muted", "host-1",
			[]string{`[{"muted":1}]`, `[{"muted":1}]`, heldSeatOfDid1}, true, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			ResetHost()
			Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
			Host.QueryResults = c.reads
			a, err := AdmitToSpace(sfuSpace, c.user, "ios-a", "did-1")
			if err != nil {
				t.Fatal(err)
			}
			w := Host.WebRTC
			// MUTATION: device "" — a seat taken on one phone lets every session of
			// the account into the room, a removed device's still-valid one included.
			// MUTATION: admit, then webrtc_mute and webrtc_mute_video —
			// the device is forwarded between the admission and the mutes, and a
			// second call is a second way to fail.
			if len(w) != 1 || w[0].Op != "admit_with_mutes" || w[0].Device != "did-1" || w[0].User != c.user ||
				w[0].Room != "s-1" || w[0].TTLSeconds != 1860 {
				t.Fatalf("one call: that session alone, to the limit: %+v", w)
			}
			// MUTATION: no video mute — a listener's modified client publishes a
			// camera and the room forwards it. MUTATION: the microphone's mute
			// stated for the camera.
			if w[0].Muted != c.muted || w[0].VideoMuted != c.video {
				t.Fatalf("muted=%t video_muted=%t, want %t %t", w[0].Muted, w[0].VideoMuted, c.muted, c.video)
			}
			if a.Room != "s-1" || a.UserID != c.user || a.Muted != c.muted || a.VideoMuted != c.video {
				t.Fatalf("the admission answered, with the mutes it recorded: %+v", a)
			}
		})
	}
}

// A 0 from the host usually records nothing, but the gateway answers 0 too
// when it cannot write its answer to the guest AFTER the commit: the admission
// stands with the error answered. So a 0 takes the session out as well (a kick
// is harmless when nothing was admitted).
func TestAdmitToSpace_aZeroFromTheHost_isAnError_andTheSessionIsKicked(t *testing.T) {
	ResetHost()
	Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
	Host.RejectAdmits = true
	Host.QueryResults = []string{`[]`, offStageRow, `[]`, offStageRow, `[]`, offStageRow, `[]`, offStageRow, heldSeatOfDid1}
	// MUTATION: a 0 from the host read as an admission — the device is told it
	// is in, and the room refuses it.
	_, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1")
	if err == nil {
		t.Fatal("a refused admission is an error")
	}
	// MUTATION: no kick for a 0 — an admission that committed before the
	// answer failed stays in the room while the join answers an error.
	w := Host.WebRTC
	if len(w) != 2 || w[0].Op != "admit_with_mutes" || w[1].Op != "kick_device" ||
		w[1].Device != "did-1" || w[1].User != "u-a" || w[1].Room != "s-1" {
		t.Fatalf("one refused call, then that session kicked, nothing else: %+v", w)
	}
	if strings.Contains(err.Error(), "may still be admitted") {
		t.Fatalf("the kick landed: %v", err)
	}
	// Nothing is recorded as if it had landed: no second look at the seat, no
	// retry loop on a refusal (the caller retries the join), no mute call.
	if n := len(Host.Queries); n != 4 {
		t.Fatalf("only the reads before the call (audio 2, video 2), none after a refusal: %d", n)
	}

	// A kick that fails with it: both facts in the error.
	ResetHost()
	Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
	Host.RejectWebRTC = true
	Host.QueryResults = []string{`[]`, offStageRow, `[]`, offStageRow}
	if _, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1"); err == nil ||
		!strings.Contains(err.Error(), "no answer") || !strings.Contains(err.Error(), "may still be admitted") {
		t.Fatalf("both facts: %v", err)
	}
}

func TestAdmitToSpace_aMutesReadThatFails_admitsNobody(t *testing.T) {
	// The reads come first: a Space that cannot say who is muted admits nobody
	// rather than admit unmuted.
	for name, reads := range map[string][]string{
		"the mute on record":  nil,
		"the stage":           {`[]`},
		"the camera decision": {`[]`, offStageRow},
	} {
		ResetHost()
		Host.QueryResults = reads
		// MUTATION: admit first and read after — a device is forwarded while
		// the Space cannot say whether it may be.
		if _, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1"); err == nil || len(Host.WebRTC) != 0 {
			t.Fatalf("%s: a failed read is said and admits nobody: err=%v %+v", name, err, Host.WebRTC)
		}
	}
}

func TestAdmitToSpace_aDecisionThatLandedAfterTheRead_isAdmittedAgainWithIt(t *testing.T) {
	ResetHost()
	Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
	// A listener when read; on the stage when checked (a stage change landed
	// between): admitted again, unmuted, and the next check agrees.
	Host.QueryResults = []string{`[]`, offStageRow, `[]`, offStageRow,
		`[]`, onStageRow, `[]`, onStageRow,
		`[]`, onStageRow, `[]`, onStageRow,
		heldSeatOfDid1}
	if _, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1"); err != nil {
		t.Fatal(err)
	}
	// MUTATION: no check after the admission — the SFU keeps what was true
	// before the stage change, and the new speaker is not heard.
	w := Host.WebRTC
	if len(w) != 2 || !w[0].Muted || !w[0].VideoMuted || w[1].Muted || w[1].VideoMuted || w[1].Op != "admit_with_mutes" {
		t.Fatalf("muted, then admitted again with the stage's: %+v", w)
	}

	// A decision that keeps changing is said, not chased.
	ResetHost()
	Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
	Host.QueryResults = []string{`[]`, offStageRow, `[]`, offStageRow,
		`[]`, onStageRow, `[]`, onStageRow,
		`[]`, offStageRow, `[]`, offStageRow,
		`[]`, onStageRow, `[]`, onStageRow}
	_, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1")
	// Bounded, said, and the last admission (its mutes stale) taken back.
	if w := Host.WebRTC; err == nil || len(w) != spaceMediaRounds+1 || w[spaceMediaRounds].Op != "kick_device" {
		t.Fatalf("bounded, and said, and taken back: err=%v %+v", err, w)
	}
}

// The host answered, so the admission is recorded: an answer the call cannot
// read is an error with the device IN, and the device is taken out.
func TestAdmitToSpace_anAnswerThatCannotBeRead_isAnError_andTheAdmissionIsTakenBack(t *testing.T) {
	ResetHost()
	Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
	Host.AdmissionAnswer = `not json`
	Host.QueryResults = []string{`[]`, offStageRow, `[]`, offStageRow}
	_, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1")
	if err == nil || !strings.Contains(err.Error(), "malformed admission") {
		t.Fatalf("said: %v", err)
	}
	// MUTATION: landed=false on an answer that could not be read — the device
	// stays admitted while the join answers an error.
	if w := Host.WebRTC; len(w) != 2 || w[0].Op != "admit_with_mutes" || w[1].Op != "kick_device" || w[1].Device != "did-1" {
		t.Fatalf("admitted, then that session kicked: %+v", w)
	}

	// And a kick that fails is said beside it.
	ResetHost()
	Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
	Host.AdmissionAnswer = `not json`
	Host.RejectWebRTCKicks = true
	Host.QueryResults = []string{`[]`, offStageRow, `[]`, offStageRow}
	if _, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1"); err == nil ||
		!strings.Contains(err.Error(), "malformed admission") || !strings.Contains(err.Error(), "may still be admitted") {
		t.Fatalf("both facts: %v", err)
	}
}

// A refusal in a later round does not undo the round before it: that
// admission stands, with mutes the Space no longer says, and is taken back.
func TestAdmitToSpace_aRefusalInALaterRound_takesTheEarlierAdmissionBack(t *testing.T) {
	ResetHost()
	Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
	Host.RejectAdmitsAfter = 1
	// A listener when read, on the stage when checked: admitted again, and
	// the host refuses that second admission.
	Host.QueryResults = []string{`[]`, offStageRow, `[]`, offStageRow, `[]`, onStageRow, `[]`, onStageRow}
	_, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1")
	if err == nil {
		t.Fatal("said")
	}
	// MUTATION: admitted=false for a later round's refusal — round 1's
	// admission, muted, stays in the room while the join answers an error.
	w := Host.WebRTC
	if len(w) != 3 || w[0].Op != "admit_with_mutes" || w[1].Op != "admit_with_mutes" || w[2].Op != "kick_device" ||
		w[2].Device != "did-1" {
		t.Fatalf("two admissions, the second refused, then that session kicked: %+v", w)
	}
}

func TestWebRTCAdmitWithMutes_refusesATtlTheGatewayRefuses(t *testing.T) {
	for _, ttl := range []int64{0, -1, MaxWebRTCAdmissionSeconds + 1} {
		ResetHost()
		if _, landed, err := WebRTCAdmitWithMutes("s-1", "u-a", "did-1", ttl, true, true); err == nil || landed || len(Host.WebRTC) != 0 {
			t.Fatalf("ttl %d: refused before the call: err=%v %+v", ttl, err, Host.WebRTC)
		}
	}
}

// The host answers a SELECT that matches nothing with `null`, and a
// slice decoded from it is nil, which encodes as `null` again — the device
// reads that as a list it never got, on every join of a Space nobody is muted
// in. A Space with no decision on record is an empty list; a read that failed
// is not a list at all.
func TestSpaceMutesOf_noDecisionOnRecord_isAnEmptyList_aFailedReadIsNot_bug912(t *testing.T) {
	for _, raw := range []string{`null`, `[]`} {
		ResetHost()
		Host.QueryResults = []string{raw}
		mutes, ok := SpaceMutesOf("s-1")
		// MUTATION: the nil slice returned as read — "mutes":null on the wire.
		if !ok || mutes == nil || len(mutes) != 0 {
			t.Fatalf("%s: an empty list, read: %v ok=%t", raw, mutes, ok)
		}
		if b, _ := json.Marshal(mutes); string(b) != `[]` {
			t.Fatalf("%s: on the wire: %s", raw, b)
		}
	}

	ResetHost()
	Host.QueryResults = []string{`[{"user_id":"dan","muted":1,"changed_at":"t","by_user_id":"alice"}]`}
	if mutes, ok := SpaceMutesOf("s-1"); !ok || len(mutes) != 1 || mutes[0].UserID != "dan" || mutes[0].Muted != 1 {
		t.Fatalf("every decision on record: %v ok=%t", mutes, ok)
	}

	// MUTATION: a swallowed error — a failed read answered as no decisions,
	// and a device joining shows a muted person as free to talk.
	ResetHost()
	if mutes, ok := SpaceMutesOf("s-1"); ok || mutes != nil {
		t.Fatalf("a failed read is said, with no list: %v ok=%t", mutes, ok)
	}
	ResetHost()
	Host.QueryResults = []string{`not json`}
	if mutes, ok := SpaceMutesOf("s-1"); ok || mutes != nil {
		t.Fatalf("an unreadable answer is a failed read: %v ok=%t", mutes, ok)
	}
}

// The statement, as the code sends it, for
// tests/specs/space-mutes-sql.test.ts to EXECUTE against db/schema.server.sql
// (tests/vectors/space-mutes-ops.json): text cannot show that a column exists
// on the server schema, nor what comes back for a Space with two decisions,
// another Space's, or none. Fails when the statement changes and the vector
// was not written again —
// WRITE_SPACE_MUTES_VECTORS=1 go test -run TestSpaceMutesOf_bug912_vector .
func TestSpaceMutesOf_bug912_vector(t *testing.T) {
	// [0] the microphone list; [1] the camera list, [2] the read of
	// one person's camera decision, [3] the camera decision's write.
	ResetHost()
	Host.QueryResults = []string{`[]`, `[]`, `[]`}
	if _, ok := SpaceMutesOf("S"); !ok {
		t.Fatal("read")
	}
	if _, ok := SpaceVideoMutesOf("S"); !ok {
		t.Fatal("read")
	}
	if _, ok := HostVideoMuted("S", "U"); !ok {
		t.Fatal("read")
	}
	vec := []map[string]interface{}{}
	for _, q := range Host.Queries {
		var args []interface{}
		if err := json.Unmarshal([]byte(q.Args), &args); err != nil {
			t.Fatal(err)
		}
		vec = append(vec, map[string]interface{}{"kind": "query", "sql": q.Query, "args": args})
	}
	op := SpaceVideoMuteOp("S", "U", true, "2026-10-28T10:00:00.000Z", "host")
	vec = append(vec, map[string]interface{}{"kind": "exec", "sql": op.SQL, "args": op.Args})
	out, err := json.MarshalIndent(vec, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "space-mutes-ops.json")
	if os.Getenv("WRITE_SPACE_MUTES_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("a Space mute statement changed: run tests/specs/space-mutes-sql against the new one — " +
			"WRITE_SPACE_MUTES_VECTORS=1 go test -run TestSpaceMutesOf_bug912_vector .")
	}
}

func TestAdmitToSpace_aSeatLostOrTakenThroughAnotherSession_isKickedAgain(t *testing.T) {
	for name, seat := range map[string]string{
		"lost":                `[{"seat_key":"k1","held":0,"just_left":1,"kicked":0,"session_device_id":"did-1"}]`,
		"through another one": `[{"seat_key":"k1","held":1,"just_left":0,"kicked":0,"session_device_id":"did-2"}]`,
	} {
		ResetHost()
		Host.QueryResults = []string{`[]`, offStageRow, `[]`, offStageRow, `[]`, offStageRow, `[]`, offStageRow, seat}
		if _, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1"); err == nil {
			t.Fatalf("%s: said", name)
		}
		// MUTATION: no second read of the seat — a removal landing between the
		// seat and this admission leaves the device admitted with no seat.
		if w := Host.WebRTC; w[len(w)-1].Op != "kick_device" || w[len(w)-1].Device != "did-1" {
			t.Fatalf("%s: this admission taken back: %+v", name, w)
		}
	}
	ResetHost()
	// A seat that names no session admits nobody.
	if _, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", ""); err == nil || len(Host.WebRTC) != 0 {
		t.Fatalf("no session, no admission: %+v", Host.WebRTC)
	}
}

func TestSpaceVisible_theHostAndTheStage_whateverTheMicrophone(t *testing.T) {
	for _, c := range []struct {
		name    string
		user    string
		reads   []string
		visible bool
	}{
		{"the host", "host-1", nil, true},
		{"the stage", "u-a", []string{`[]`, `[{"held":1,"on_stage":1}]`}, true},
		{"a listener", "u-a", []string{`[]`, `[{"held":1,"on_stage":0}]`}, false},
		// A camera decision lifted is no decision.
		{"the stage, a camera decision lifted", "u-a", []string{`[{"muted":0}]`, `[{"held":1,"on_stage":1}]`}, true},
	} {
		ResetHost()
		Host.QueryResults = c.reads
		visible, ok := SpaceVisible(sfuSpace, c.user)
		// MUTATION: the microphone's mute read for the camera — a muted
		// speaker on the stage goes dark too.
		if !ok || visible != c.visible {
			t.Fatalf("%s: visible=%t ok=%t", c.name, visible, ok)
		}
		for _, q := range Host.Queries {
			if strings.Contains(q.Query, "space_mutes") {
				t.Fatalf("%s: the camera is not the microphone: %s", c.name, q.Query)
			}
		}
	}
	ResetHost()
	if _, ok := SpaceVisible(sfuSpace, "u-a"); ok {
		t.Fatal("a failed read is said")
	}
	ResetHost()
	Host.QueryResults = []string{`[]`}
	if _, ok := SpaceVisible(sfuSpace, "u-a"); ok {
		t.Fatal("a failed stage read is said")
	}
}

// A moderator's camera-off holds over the stage, and over nothing
// else: a speaker is heard, not seen; the host's camera is their own and is not
// even read for.
func TestSpaceVisible_aModeratorsCameraOffHoldsOverTheStage_feat1023(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[{"muted":1}]`}
	visible, ok := SpaceVisible(sfuSpace, "u-a")
	// MUTATION: the decision ignored for someone on the stage — a modified
	// client keeps publishing a camera the moderator turned off.
	if !ok || visible {
		t.Fatalf("camera off by a moderator: visible=%t ok=%t", visible, ok)
	}
	if len(Host.Queries) != 1 || !strings.Contains(Host.Queries[0].Query, "space_video_mutes") ||
		strings.Contains(Host.Queries[0].Query, "space_participants") {
		t.Fatalf("the decision is read first, and settles it: %+v", Host.Queries)
	}

	// The host: never read for, whatever a row says.
	ResetHost()
	Host.QueryResults = []string{`[{"muted":1}]`}
	// MUTATION: the host's camera read like anyone's — a stray row hides the
	// host from their own Space.
	if visible, ok := SpaceVisible(sfuSpace, "host-1"); !ok || !visible || len(Host.Queries) != 0 {
		t.Fatalf("the host's camera is the host's own: visible=%t ok=%t queries=%d", visible, ok, len(Host.Queries))
	}
}

func TestSyncSpaceVideo_theSFUStopsAndResumesTheCamera_followingTheDecision_feat1023(t *testing.T) {
	for _, c := range []struct {
		name   string
		reads  []string
		videoM bool
	}{
		{"camera off by a moderator", []string{`[{"muted":1}]`, `[{"muted":1}]`}, true},
		{"the stage, decision lifted: seen again", []string{`[{"muted":0}]`, `[{"held":1,"on_stage":1}]`, `[{"muted":0}]`, `[{"held":1,"on_stage":1}]`}, false},
		{"a listener, decision lifted: still not seen", []string{`[{"muted":0}]`, `[{"held":1,"on_stage":0}]`, `[{"muted":0}]`, `[{"held":1,"on_stage":0}]`}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			ResetHost()
			Host.QueryResults = c.reads
			if err := SyncSpaceVideo(sfuSpace, "u-a"); err != nil {
				t.Fatal(err)
			}
			// MUTATION: SyncSpaceVideo sends the microphone's call (webrtc_mute)
			// — the camera stays forwarded.
			if w := Host.WebRTC; len(w) != 1 || w[0].Op != "mute_video" || w[0].Muted != c.videoM || w[0].User != "u-a" || w[0].Room != "s-1" {
				t.Fatalf("the camera only: %+v", w)
			}
		})
	}
}

func TestSyncSpaceMedia_setsTheAudioThenTheVideo(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`[]`, `[{"held":1,"on_stage":1}]`, `[]`, `[{"held":1,"on_stage":1}]`,
		`[]`, `[{"held":1,"on_stage":1}]`, `[]`, `[{"held":1,"on_stage":1}]`}
	if err := SyncSpaceMedia(sfuSpace, "u-a"); err != nil {
		t.Fatal(err)
	}
	if w := Host.WebRTC; len(w) != 2 || w[0].Op != "mute" || w[0].Muted || w[1].Op != "mute_video" || w[1].Muted {
		t.Fatalf("the stage heard and seen: %+v", w)
	}
}

// An admission that landed is never left standing under an error: its mutes
// may be stale (a host mute that committed and synced between the read and the
// admission was overwritten), and a modified client ignores the error it is
// answered and stays connected.
func TestAdmitToSpace_anErrorAfterAnAdmission_takesTheAdmissionBack(t *testing.T) {
	for name, c := range map[string]struct {
		reads []string
	}{
		// The read that checks the mutes after the admission fails.
		"the post-admit read fails": {[]string{`[]`, offStageRow, `[]`, offStageRow}},
		// The seat read after the admission fails.
		"the seat read fails": {[]string{`[]`, offStageRow, `[]`, offStageRow, `[]`, offStageRow, `[]`, offStageRow}},
	} {
		t.Run(name, func(t *testing.T) {
			ResetHost()
			Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
			Host.QueryResults = c.reads
			_, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1")
			if err == nil {
				t.Fatal("the failure is returned")
			}
			// MUTATION: no kick — the device stays admitted, with stale
			// mutes, while the call answers an error.
			w := Host.WebRTC
			if len(w) != 2 || w[0].Op != "admit_with_mutes" || w[1].Op != "kick_device" ||
				w[1].Device != "did-1" || w[1].User != "u-a" || w[1].Room != "s-1" {
				t.Fatalf("admitted, then that session kicked: %+v", w)
			}
			if strings.Contains(err.Error(), "may still be admitted") {
				t.Fatalf("the kick landed: %v", err)
			}
		})
	}
}

func TestAdmitToSpace_aKickThatFailsAfterAnError_isSaidWithTheError(t *testing.T) {
	ResetHost()
	Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
	Host.RejectWebRTCKicks = true
	Host.QueryResults = []string{`[]`, offStageRow, `[]`, offStageRow}
	_, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1")
	// Both facts, neither swallowed: why the call failed, and that the device
	// may still be admitted.
	if err == nil || !strings.Contains(err.Error(), "could not check whether the audio and video") ||
		!strings.Contains(err.Error(), "may still be admitted") {
		t.Fatalf("both facts in the error: %v", err)
	}
}

// The mutes flip under every round (a stage change landing, then another):
// the third round still differs, and that is said — with the last admission,
// whose mutes are stale, taken back.
func TestAdmitToSpace_mutesThatKeepChanging_areSaid_andTheLastAdmissionIsTakenBack(t *testing.T) {
	ResetHost()
	Host.ClockMs = time.Date(2026, 10, 23, 10, 30, 0, 0, time.UTC).UnixMilli()
	// Read off the stage; after round 1 on it; after round 2 off; after round 3
	// on again.
	Host.QueryResults = []string{`[]`, offStageRow, `[]`, offStageRow,
		`[]`, onStageRow, `[]`, onStageRow,
		`[]`, offStageRow, `[]`, offStageRow,
		`[]`, onStageRow, `[]`, onStageRow}
	_, err := AdmitToSpace(sfuSpace, "u-a", "ios-a", "did-1")
	// MUTATION: the exhausted rounds answered as success (nil) — a device
	// whose mutes are not what the Space says stays admitted, answered ok.
	if err == nil || !strings.Contains(err.Error(), "kept changing") {
		t.Fatalf("said: %v", err)
	}
	w := Host.WebRTC
	if len(w) != spaceMediaRounds+1 {
		t.Fatalf("%d admissions, then the kick: %+v", spaceMediaRounds, w)
	}
	for i := 0; i < spaceMediaRounds; i++ {
		if w[i].Op != "admit_with_mutes" {
			t.Fatalf("round %d admits: %+v", i+1, w)
		}
	}
	if k := w[spaceMediaRounds]; k.Op != "kick_device" || k.Device != "did-1" || k.User != "u-a" || k.Room != "s-1" {
		t.Fatalf("then that session kicked: %+v", w)
	}
	if strings.Contains(err.Error(), "may still be admitted") {
		t.Fatalf("the kick landed: %v", err)
	}
	// The seat was never looked at: the join is refused before it.
	if n := len(Host.Queries); n != 16 {
		t.Fatalf("only the reads of the rounds: %d", n)
	}
}
