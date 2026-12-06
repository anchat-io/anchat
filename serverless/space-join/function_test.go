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

const joinReq = `{"space_id":"sp1","device_id":"ios-carol"}`

// noSeat / heldSeat / justLeft are this device's own seat, as SeatOf reads it.
const noSeat = `[]`
const heldSeat = `[{"seat_key":"k-mine","held":1,"just_left":0,"kicked":0}]`
const justLeft = `[{"seat_key":"k-mine","held":0,"just_left":1,"kicked":0}]`

// offStage / onStage are the person's stage over the seats they hold (PersonStage).
const offStage = `[{"on_stage_at":"","stage_changed_at":""}]`
const onStage = `[{"on_stage_at":"2026-09-30T20:10:00.000Z","stage_changed_at":"2026-09-30T20:10:00.000Z"}]`

// What the room's admission reads after the seat (AdmitToSpace): for the
// audio, the mute on record and the stage over the person's seats (StageOf;
// never asked for the host), twice — once to set the SFU, once to check it —
// then for the video the camera decision and the stage, twice (neither asked
// for the host); then this device's seat again; and what the answer reads after
// it: every mute on record, then every camera decision on record.
const notMuted = `[]`
const muted = `[{"muted":1}]`
const heldOff = `[{"held":1,"on_stage":0}]`
const heldOn = `[{"held":1,"on_stage":1}]`

// mySeat / lostSeat are this device's seat read again after the admission
// (SeatOf): held through the caller's session, or lost meanwhile.
const mySeat = `[{"seat_key":"k-mine","held":1,"just_left":0,"kicked":0,"session_device_id":"did-test"}]`
const lostSeat = `[{"seat_key":"k-mine","held":0,"just_left":1,"kicked":0,"session_device_id":"did-test"}]`
const noMutes = `[]`

// registered is the device-standing batch of a device of the account.
var registered = oh.BatchOf(
	[]map[string]interface{}{{"device_id": "ios-carol", "lapsed": 0}}, []map[string]interface{}{},
	[]map[string]interface{}{}, []map[string]interface{}{}, oh.BoundRows, oh.NoRows,
)
var revoked = oh.BatchOf(
	[]map[string]interface{}{}, []map[string]interface{}{{"device_id": "ios-carol"}},
	[]map[string]interface{}{}, []map[string]interface{}{}, oh.BoundRows, oh.NoRows,
)

func joining(user string, standing string, queries ...string) {
	as(user, queries...)
	oh.Host.BatchResults = []string{standing}
}

func TestJoin_aFreeMemberJoinsAndIsToldWhoIsThere(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat,
		`[{"seat_key":"k0","user_id":"alice","joined_at":"x","hand_raised_at":null}]`, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, joinReq)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"seats":[{`) ||
		!strings.Contains(out, `"seat_key":"`) {
		t.Fatalf("want ok with its seat and the people in it, got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO space_participants", "COUNT(DISTINCT user_id)", "INSERT INTO events")
	if strings.Contains(oh.ArgsOf(ops, "INSERT INTO events"), "ios-carol") {
		t.Fatalf("no member may be told a device id")
	}
	if !announced("space.participant_joined") {
		t.Fatalf("the join must be announced")
	}
}

func TestJoin_aDeviceRemovedFromTheAccountIsRefused(t *testing.T) {
	joining("carol", revoked, liveSpace, role("MEMBER"))
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"DEVICE_REVOKED"`) {
		t.Fatalf("want DEVICE_REVOKED, got %s", out)
	}
	if len(oh.Host.TxOps) != 1 { // the standing batch only
		t.Fatalf("nothing may be written")
	}
}

func TestJoin_theFifthPersonIsToldItIsFull(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice", "bob", "dan", "eve"))
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"SPACE_FULL"`) {
		t.Fatalf("want SPACE_FULL, got %s", out)
	}
}

func TestJoin_theHostsSeatIsHeldForTheHost(t *testing.T) {
	// Three members fill every seat but the host's: a fourth is refused ...
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("bob", "dan", "eve"))
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"SPACE_FULL"`) {
		t.Fatalf("want SPACE_FULL, got %s", out)
	}
	// ... and the host still gets in.
	joining("alice", registered, liveSpace, role("OWNER"), noSeat, seated("bob", "dan", "eve"), offStage, members, notMuted, notMuted, mySeat, `[]`, noMutes, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the host must get into their own Space, got %s", out)
	}
}

func TestJoin_aSecondDeviceOfASeatedUserTakesNoSecondSeat(t *testing.T) {
	joining("bob", registered, liveSpace, role("MEMBER"), noSeat, seated("alice", "bob", "dan", "eve"), offStage, members, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, noMutes, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a seated user's other device must get in, got %s", out)
	}
}

func TestJoin_anAccountHasAtMostThreeDevicesInASpace(t *testing.T) {
	three := "[" + seat("carol", "a", 0, 0) + "," + seat("carol", "b", 0, 0) + "," + seat("carol", "c", 0, 0) + "]"
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, three)
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"TOO_MANY_DEVICES"`) {
		t.Fatalf("want TOO_MANY_DEVICES, got %s", out)
	}
}

func TestJoin_someoneRemovedCannotComeBack(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, "["+seat("carol", "ios-carol", 1, 1)+"]")
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"KICKED"`) {
		t.Fatalf("want KICKED, got %s", out)
	}
}

func TestJoin_anEndedSpaceIsSaidToHaveEnded(t *testing.T) {
	joining("carol", registered, endedSpace, role("MEMBER"))
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"SPACE_ENDED"`) {
		t.Fatalf("want SPACE_ENDED, got %s", out)
	}
}

func TestJoin_aNonMemberIsRefused(t *testing.T) {
	joining("mallory", registered, liveSpace, notMember)
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"AUTH_FORBIDDEN"`) {
		t.Fatalf("want AUTH_FORBIDDEN, got %s", out)
	}
}

func TestJoin_theLastSeatLostToARaceSaysFullAndAnnouncesNothing(t *testing.T) {
	// Read three seated, a concurrent join took the fourth before this write.
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice", "bob", "dan"), offStage, members,
		liveSpace, seated("alice", "bob", "dan", "eve"), noSeat)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"SPACE_FULL"`) {
		t.Fatalf("want SPACE_FULL, got %s", out)
	}
	if announced("space.participant_joined") {
		t.Fatalf("a join that did not land must not be announced")
	}
}

func TestJoin_aLostSeatWhoseReasonCannotBeReadSaysSo(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members) // re-reads fail
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("want STORAGE_ERROR, got %s", out)
	}
}

func TestJoin_aDeviceAlreadyInIsAnsweredWithoutAnnouncingIt(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), heldSeat, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, noMutes, noMutes)
	out := oh.RunMain(t, main, joinReq)
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"k-mine"`) {
		t.Fatalf("want its own seat, deduped, got %s", out)
	}
	if len(oh.Host.TxOps) != 1 || announced("space.participant_joined") { // the standing batch only
		t.Fatalf("a repeated join must announce nothing")
	}
	if len(oh.Host.Executes) != 1 || !strings.Contains(oh.Host.Executes[0].Query, "SET last_seen_at") {
		t.Fatalf("a repeated join is a sign of life: last_seen_at must be refreshed, got %v", oh.Host.Executes)
	}
}

func TestJoin_theSeatKeepsTheSessionItAdmits(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, noMutes, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, got %s", out)
	}
	// MUTATION: the seat names no session — the freed seat's kick cannot name
	// the device, and lets the person's every device go, or none.
	ops := oh.CommitWith(t, "INSERT INTO space_participants")
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO space_participants"), "session_device_id = excluded.session_device_id") ||
		!strings.Contains(oh.ArgsOf(ops, "INSERT INTO space_participants"), oh.TestSessionDeviceID) {
		t.Fatalf("the caller's session, on the seat and on a seat taken again: %v", ops)
	}
}

func TestJoin_aDeviceInThroughANewSession_letsTheOldOneGo(t *testing.T) {
	// Its hardware key replaced and bound again: the seat it holds was
	// admitted to the old session.
	oldSession := `[{"seat_key":"k-mine","held":1,"just_left":0,"kicked":0,"session_device_id":"did-old"}]`
	joining("carol", registered, liveSpace, role("MEMBER"), oldSession,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, noMutes, noMutes)
	out := oh.RunMain(t, main, joinReq)
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want its seat, got %s", out)
	}
	// MUTATION: the old session left admitted — a phone the account no longer
	// answers for keeps the room.
	w := oh.Host.WebRTC
	if len(w) < 2 || w[0].Op != "kick_device" || w[0].Device != "did-old" || w[1].Op != "admit_with_mutes" ||
		w[1].Device != oh.TestSessionDeviceID {
		t.Fatalf("the old session let go, the new one admitted: %+v", w)
	}
	if !strings.Contains(oh.Host.Executes[0].Args, oh.TestSessionDeviceID) {
		t.Fatalf("the seat now names the new session: %v", oh.Host.Executes)
	}
}

func TestJoin_aRejoinRightAfterLeavingWaits(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), justLeft)
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"RATE_LIMITED"`) {
		t.Fatalf("want RATE_LIMITED, got %s", out)
	}
}

func TestJoin_aFirstSeatGetsARandomKeyNeverTheDeviceId(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, noMutes, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.RunMain(t, main, joinReq)
	ops := oh.CommitWith(t, "INSERT INTO space_participants")
	var key string
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO space_participants") {
			key, _ = op.Args[1].(string)
		}
	}
	if len(key) != 32 || strings.Contains(key, "carol") {
		t.Fatalf("want a 16-byte random hex key, got %q", key)
	}
}

func TestJoin_aDeviceJoiningWhileThePersonIsOnTheStageIsOnItToo(t *testing.T) {
	// Bob's phone is on the stage; his tablet joins. His seats must agree, or
	// the phone leaving would take him off the stage with the tablet's mic open.
	joining("bob", registered, liveSpace, role("MEMBER"), noSeat, seated("alice", "bob"), onStage, members, notMuted, heldOn, notMuted, heldOn, notMuted, heldOn, notMuted, heldOn, mySeat, `[]`, noMutes, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO space_participants", "on_stage_at = excluded.on_stage_at")
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO space_participants"), "2026-09-30T20:10:00.000Z") {
		t.Fatalf("the seat must carry the person's stage")
	}
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO events"), `on_stage_at`) {
		t.Fatalf("the event must carry it too")
	}
}

func TestJoin_aStageReadThatFailsIsNotOffTheStage(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice")) // stage read fails
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"STORAGE_ERROR"`) {
		t.Fatalf("want STORAGE_ERROR, got %s", out)
	}
	if len(oh.Host.TxOps) != 1 { // the standing batch only
		t.Fatalf("nothing may be written")
	}
}

func TestJoin_aStageChangeWhileJoiningIsNotUndone(t *testing.T) {
	// Read Bob on the stage; a moderator took him down before the seat landed.
	joining("bob", registered, liveSpace, role("MEMBER"), noSeat, seated("alice", "bob"), onStage, members,
		liveSpace, seated("alice", "bob"), noSeat, offStage)
	oh.Host.TxResults = []string{oh.TxAutoLost}
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"RATE_LIMITED"`) {
		t.Fatalf("want RATE_LIMITED, got %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO space_participants")
	if !strings.Contains(sqlOf(ops, "INSERT INTO space_participants"), "COALESCE((SELECT MAX(on_stage_at)") {
		t.Fatalf("the insert must hold the stage it read")
	}
	if announced("space.participant_joined") {
		t.Fatalf("a seat that did not land must not be announced")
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

// The seat is what admits the device to the Space's room: the
// admission lasts to the Space's limit and a minute past
// it, for the session that took the seat alone; a listener is neither heard
// nor seen, the host and the stage are, and a moderator's mute holds over the
// microphone.
func TestJoin_theSeatAdmitsThePersonToTheRoom_andSetsWhetherTheyAreHeard(t *testing.T) {
	for _, c := range []struct {
		name   string
		user   string
		reads  []string
		muted  bool
		hidden bool
	}{
		{"a listener is not heard", "carol", []string{notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat}, true, true},
		{"the stage is heard", "bob", []string{notMuted, heldOn, notMuted, heldOn, notMuted, heldOn, notMuted, heldOn, mySeat}, false, false},
		{"the host is heard", "alice", []string{notMuted, notMuted, mySeat}, false, false},
		// A moderator's camera-off over the stage — heard, not seen.
		// Audio reads twice (the mute, the stage), the camera once (the
		// decision settles it), each before and after the admission.
		{"the stage, camera off by a moderator: heard, not seen", "bob",
			[]string{notMuted, heldOn, muted, notMuted, heldOn, muted, mySeat}, false, true},
		// MUTATION: the microphone's mute read for the camera.
		{"a muted host is not", "alice", []string{muted, muted, mySeat}, true, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			stage := offStage
			if c.user == "bob" {
				stage = onStage
			}
			r := c.user
			if r == "alice" {
				r = "OWNER"
			} else {
				r = "MEMBER"
			}
			q := []string{liveSpace, role(r), noSeat, seated("dan"), stage, members}
			q = append(q, c.reads...)
			q = append(q, `[]`, noMutes, noMutes)
			joining(c.user, registered, q...)
			oh.Host.TxResults = []string{oh.TxAuto}
			oh.Host.ClockMs = 1790800200000 // 2026-09-30T20:30:00Z, half an hour before ends_at
			out := oh.RunMain(t, main, `{"space_id":"sp1","device_id":"ios-carol"}`)
			if !strings.Contains(out, `"ok":true`) {
				t.Fatalf("want ok, got %s", out)
			}
			// MUTATION: no admission — with the namespace requiring one, nobody
			// gets into a Space's room. MUTATION: device "" — a seat taken on
			// one phone lets every session of the account in, a removed
			// device's still-valid one included. MUTATION:
			// admit, then mute — the device is heard between the two calls, and
			// a second call is a second way to fail.
			if len(oh.Host.WebRTC) != 1 || oh.Host.WebRTC[0].Op != "admit_with_mutes" || oh.Host.WebRTC[0].Room != "sp1" ||
				oh.Host.WebRTC[0].User != c.user || oh.Host.WebRTC[0].Device != oh.TestSessionDeviceID {
				t.Fatalf("admitted to the room, already muted, the caller's session alone: %+v", oh.Host.WebRTC)
			}
			// MUTATION: the gateway's longest admission — a person outlives a
			// Space that ended at its limit.
			if ttl := oh.Host.WebRTC[0].TTLSeconds; ttl != 1860 {
				t.Fatalf("to the limit and a minute: %d s", ttl)
			}
			// MUTATION: everyone heard — a listener speaks over the stage.
			if m := oh.Host.WebRTC[0]; m.Muted != c.muted {
				t.Fatalf("heard as the Space says: %+v", m)
			}
			// MUTATION: no video mute — a listener's modified client publishes
			// a camera, and the room forwards it.
			if v := oh.Host.WebRTC[0]; v.VideoMuted != c.hidden {
				t.Fatalf("seen as the Space says: %+v", v)
			}
		})
	}
}

func TestJoin_aRoomThatDoesNotTakeThePersonIsSaid_andRetried(t *testing.T) {
	// The reads before the admission answer: the refusal is the room's.
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff)
	oh.Host.TxResults = []string{oh.TxAuto}
	oh.Host.RejectWebRTC = true
	out := oh.RunMain(t, main, joinReq)
	// MUTATION: answered ok — the device joins a room that will refuse it,
	// and nothing tries again.
	if !strings.Contains(out, `"SERVICE_UNAVAILABLE"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("an admission refused is said, retryable: %s", out)
	}
	// A 0 from the host takes the session out (it can follow the
	// commit) and no mute call follows; the answer carries neither the room's
	// admission nor the lists a joined device draws.
	if w := oh.Host.WebRTC; len(w) != 2 || w[0].Op != "admit_with_mutes" || w[1].Op != "kick_device" {
		t.Fatalf("one refused admission, then the session kicked: %+v", w)
	}
	if strings.Contains(out, `"admission"`) || strings.Contains(out, `"mutes"`) {
		t.Fatalf("a refused join answers no room: %s", out)
	}
}

func TestJoin_theAnswerCarriesEveryMuteOnRecord(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, `[{"user_id":"dan","muted":1,"changed_at":"t","by_user_id":"alice"}]`, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, joinReq)
	// MUTATION: no mutes — a device joining shows a muted person as free to talk.
	if !strings.Contains(out, `"mutes":[{"user_id":"dan","muted":1`) || !strings.Contains(out, `"mutes_ok":true`) {
		t.Fatalf("every mute on record: %s", out)
	}
}

// The host answers a SELECT that matches nothing with `null`. A Space
// nobody is muted in answered `"mutes":null` beside `"mutes_ok":true`, which the
// device read as a list it never got (space.join_mutes_unread) on every join.
// "Nobody is muted" and "the read failed" are two facts, two answers.
func TestJoin_aSpaceNobodyIsMutedIn_answersAnEmptyList_notNull_bug912(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, `null`, `null`)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, joinReq)
	// MUTATION: the nil slice answered as read.
	if !strings.Contains(out, `"mutes":[]`) || !strings.Contains(out, `"mutes_ok":true`) {
		t.Fatalf("no decisions on record: an empty list, read: %s", out)
	}
}

func TestJoin_aMutesReadThatFails_isSaid_notAnEmptyList_bug912(t *testing.T) {
	// The script ends after the seats: the mutes read gets no answer (nor the
	// camera list's, which is read after it).
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, joinReq)
	// MUTATION: the read's error swallowed — a muted person looks free to talk
	// on the joining device, and nothing says the list was never read.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"mutes":null`) || !strings.Contains(out, `"mutes_ok":false`) {
		t.Fatalf("a read that failed is said, with no list: %s", out)
	}
	logged := strings.Join(oh.Host.Logs, "\n")
	if !strings.Contains(logged, "space-join: mutes read failed") {
		t.Fatalf("and logged: %s", logged)
	}
}

// The answer carries the camera decisions in a list of their own,
// beside the microphone's — a device joining shows a person whose camera a
// moderator turned off as locked from the first frame.
func TestJoin_theAnswerCarriesEveryCameraDecisionOnRecord_feat1023(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, noMutes,
		`[{"user_id":"dan","muted":1,"changed_at":"t","by_user_id":"alice"}]`)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, joinReq)
	// MUTATION: no camera list — a rejoining device draws a camera a moderator
	// turned off as free to turn on.
	if !strings.Contains(out, `"video_mutes":[{"user_id":"dan","muted":1`) || !strings.Contains(out, `"video_mutes_ok":true`) {
		t.Fatalf("every camera decision on record: %s", out)
	}
	// MUTATION: the camera decision folded into `mutes` — a person muted would
	// read as a camera off, and the other way round.
	if !strings.Contains(out, `"mutes":[]`) {
		t.Fatalf("the microphone's list is its own: %s", out)
	}
}

func TestJoin_aSpaceWithNoCameraDecision_answersAnEmptyList_aFailedReadIsNot_feat1023(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, noMutes, `null`)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, joinReq)
	if !strings.Contains(out, `"video_mutes":[]`) || !strings.Contains(out, `"video_mutes_ok":true`) {
		t.Fatalf("no decisions on record: an empty list, read: %s", out)
	}

	// The camera list alone fails to read: the microphone's list is still told.
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	out = oh.RunMain(t, main, joinReq)
	// MUTATION: the failure swallowed as an empty list — a camera a moderator
	// turned off looks free on the joining device.
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"video_mutes":null`) ||
		!strings.Contains(out, `"video_mutes_ok":false`) || !strings.Contains(out, `"mutes_ok":true`) {
		t.Fatalf("a read that failed is said, for that list alone: %s", out)
	}
	if logged := strings.Join(oh.Host.Logs, "\n"); !strings.Contains(logged, "space-join: camera decisions read failed") {
		t.Fatalf("and logged: %s", logged)
	}
}

// A removal landing between the seat and the admission (its kick before the
// admission, which lifts it) must not leave a person with no seat in the room.
func TestJoin_aSeatLostWhileBeingAdmitted_isKickedAgain_andSaid(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, lostSeat)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, joinReq)
	if !strings.Contains(out, `"SERVICE_UNAVAILABLE"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("a seat lost while admitted is said, retryable: %s", out)
	}
	// MUTATION: no second look at the seat — a removed device stays admitted.
	w := oh.Host.WebRTC
	if len(w) != 2 || w[1].Op != "kick_device" || w[1].User != "carol" || w[1].Device != oh.TestSessionDeviceID {
		t.Fatalf("admitted, then that session kicked again: %+v", w)
	}
}

// A seat taken again is held: what an earlier freeing owed the SFU is no longer
// owed by it, and its next freeing owes its own.
func TestJoin_aSeatTakenAgainOwesNoRelease_untilItIsFreedAgain(t *testing.T) {
	joining("carol", registered, liveSpace, role("MEMBER"), noSeat, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, noMutes, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, got %s", out)
	}
	// MUTATION: released_at kept — the seat's next freeing finds it settled,
	// and a kick that fails then is never tried again.
	oh.CommitWith(t, "released_at = NULL")
}

func TestJoin_aSeatTakenAgainThroughANewSession_letsTheOldOneGoFirst(t *testing.T) {
	// The seat was freed with its old session's kick still owed.
	freedOld := `[{"seat_key":"k-mine","held":0,"just_left":0,"kicked":0,"session_device_id":"did-old"}]`
	joining("carol", registered, liveSpace, role("MEMBER"), freedOld, seated("alice"), offStage, members,
		notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, notMuted, heldOff, mySeat, `[]`, noMutes, noMutes)
	oh.Host.TxResults = []string{oh.TxAuto}
	if out := oh.RunMain(t, main, joinReq); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want ok, got %s", out)
	}
	// MUTATION: the seat written over first — the old session's owed kick is
	// lost, and it stays admitted until its admission runs out.
	w := oh.Host.WebRTC
	if len(w) < 2 || w[0].Op != "kick_device" || w[0].Device != "did-old" || w[1].Op != "admit_with_mutes" {
		t.Fatalf("the old session let go before the seat is taken again: %+v", w)
	}
}
