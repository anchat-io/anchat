package oramahost

import (
	"errors"
	"fmt"
	"time"
)

// A Space's room at the SFU follows the Space: with the namespace's `require_admission` on, only a device that
// holds a seat is admitted to the room (`space_id`) — that device's session,
// the gateway's `did`, never every session of the account — a
// device whose seat is freed is kicked, only the people the Space lets speak
// are heard (the host and whoever is on the stage, unless a moderator muted
// them, `space_mutes`), and only they are seen (the host and the stage, unless a
// moderator turned their camera off, `space_video_mutes`). The SFU
// holds each of these against a modified client; the app's own state is what a
// person sees.
//
// Every write that frees a seat is followed by SettleRoom, after its commit:
// the row is the record, so a device whose join lands between the write's
// reads and its commit is let go too, and a kick that did not land is owed
// (`released_at` NULL on the freed seat) and tried again by space-reap.

// SpaceMute is a moderator's last decision on a person's microphone.
type SpaceMute struct {
	UserID    string `json:"user_id"`
	Muted     int    `json:"muted"`
	ChangedAt string `json:"changed_at"`
	ByUserID  string `json:"by_user_id"`
}

// SpaceMutesOf is every decision on record for the Space — what a joining
// device stores, so its copy is the server's.
//
// Two facts, two representations: a read that failed is
// (nil, false); a Space with no decision on record is an EMPTY list, which
// encodes as `[]`. The host answers a SELECT with no rows as `null`, which
// decodes to a nil slice and encoded as `null` again — and the device reads a
// `null` list as one it never got (`space.join_mutes_unread`), on every join of
// every Space nobody was muted in.
func SpaceMutesOf(spaceID string) ([]SpaceMute, bool) {
	var rows []SpaceMute
	if !DBQueryInto(SpaceMutesSQL, []interface{}{spaceID}, &rows) {
		return nil, false
	}
	if rows == nil {
		// The host's `null` decoded to nil: no decision on record, which is an
		// empty list on the wire, not a list that was never read.
		rows = []SpaceMute{}
	}
	return rows, true
}

// SpaceMutesSQL is the statement SpaceMutesOf sends (executed against the real
// server schema by tests/specs/space-mutes-sql.test.ts, through
// tests/vectors/space-mutes-ops.json).
const SpaceMutesSQL = `SELECT user_id, muted, changed_at, by_user_id FROM space_mutes
		 WHERE space_id = ? ORDER BY changed_at`

// HostMuted is whether a moderator's mute on userID stands. ok=false when the
// read failed.
func HostMuted(spaceID, userID string) (muted bool, ok bool) {
	var rows []struct {
		Muted int `json:"muted"`
	}
	if !DBQueryInto(
		`SELECT muted FROM space_mutes WHERE space_id = ? AND user_id = ?`,
		[]interface{}{spaceID, userID}, &rows,
	) {
		return false, false
	}
	return len(rows) > 0 && rows[0].Muted == 1, true
}

// SpaceMuteOp records a moderator's decision, the newest winning — a decision
// made earlier and landing later changes nothing newer — and at most one
// change a second per person: every change is announced to every member.
func SpaceMuteOp(spaceID, userID string, muted bool, changedAt, byUserID string) DBOp {
	flag := 0
	if muted {
		flag = 1
	}
	return Exec(
		`INSERT INTO space_mutes (space_id, user_id, muted, changed_at, by_user_id)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(space_id, user_id) DO UPDATE
		   SET muted = excluded.muted, changed_at = excluded.changed_at, by_user_id = excluded.by_user_id
		   WHERE excluded.changed_at > space_mutes.changed_at
		     AND space_mutes.changed_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 seconds')`,
		spaceID, userID, flag, changedAt, byUserID,
	)
}

// SpaceVideoMute is a moderator's last decision on a person's camera
// (`space_video_mutes`): the same shape as SpaceMute, and a fact of
// its own — a person can be muted and seen, or heard and not seen.
type SpaceVideoMute struct {
	UserID    string `json:"user_id"`
	Muted     int    `json:"muted"`
	ChangedAt string `json:"changed_at"`
	ByUserID  string `json:"by_user_id"`
}

// SpaceVideoMutesOf is every camera decision on record for the Space — what a
// joining device stores beside the microphone's, so its copy is the server's.
// A read that failed is (nil, false); a Space with no camera decision is an
// EMPTY list (`[]`), not a list that was never read.
func SpaceVideoMutesOf(spaceID string) ([]SpaceVideoMute, bool) {
	var rows []SpaceVideoMute
	if !DBQueryInto(SpaceVideoMutesSQL, []interface{}{spaceID}, &rows) {
		return nil, false
	}
	if rows == nil {
		rows = []SpaceVideoMute{}
	}
	return rows, true
}

// SpaceVideoMutesSQL is the statement SpaceVideoMutesOf sends (executed against
// the real server schema by tests/specs/space-mutes-sql.test.ts, through
// tests/vectors/space-mutes-ops.json).
const SpaceVideoMutesSQL = `SELECT user_id, muted, changed_at, by_user_id FROM space_video_mutes
		 WHERE space_id = ? ORDER BY changed_at`

// HostVideoMutedSQL is the statement HostVideoMuted sends.
const HostVideoMutedSQL = `SELECT muted FROM space_video_mutes WHERE space_id = ? AND user_id = ?`

// HostVideoMuted is whether a moderator's camera-off on userID stands.
// ok=false when the read failed.
func HostVideoMuted(spaceID, userID string) (muted bool, ok bool) {
	var rows []struct {
		Muted int `json:"muted"`
	}
	if !DBQueryInto(HostVideoMutedSQL, []interface{}{spaceID, userID}, &rows) {
		return false, false
	}
	return len(rows) > 0 && rows[0].Muted == 1, true
}

// SpaceVideoMuteOp records a moderator's camera decision under the microphone
// decision's own rule: the newest wins — a decision made earlier and landing
// later changes nothing newer — and at most one change a second per person.
// The two kinds are paced apart: a microphone change does not hold back a
// camera change, and the other way round.
func SpaceVideoMuteOp(spaceID, userID string, muted bool, changedAt, byUserID string) DBOp {
	flag := 0
	if muted {
		flag = 1
	}
	return Exec(
		SpaceVideoMuteSQL,
		spaceID, userID, flag, changedAt, byUserID,
	)
}

// SpaceVideoMuteSQL is the statement SpaceVideoMuteOp sends (executed by
// tests/specs/space-mutes-sql.test.ts through tests/vectors/space-mutes-ops.json).
const SpaceVideoMuteSQL = `INSERT INTO space_video_mutes (space_id, user_id, muted, changed_at, by_user_id)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(space_id, user_id) DO UPDATE
		   SET muted = excluded.muted, changed_at = excluded.changed_at, by_user_id = excluded.by_user_id
		   WHERE excluded.changed_at > space_video_mutes.changed_at
		     AND space_video_mutes.changed_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 seconds')`

// SpaceAudible is whether the SFU forwards userID's audio: the host, or a
// person on the stage, unless a moderator muted them. ok=false when a read
// failed.
func SpaceAudible(s Space, userID string) (audible bool, ok bool) {
	muted, ok := HostMuted(s.SpaceID, userID)
	if !ok {
		return false, false
	}
	if muted {
		return false, true
	}
	if userID == s.HostUserID {
		return true, true
	}
	_, onStage, ok := StageOf(s.SpaceID, userID)
	if !ok {
		return false, false
	}
	return onStage, true
}

// SpaceVisible is whether the SFU forwards userID's video: the host, or a
// person on the stage, who each open their own camera —
// unless a moderator turned their camera off, which holds over the
// stage. The host's camera is the host's own: no decision is ever recorded on
// it (space-mute refuses one), so it is not read for them. A moderator's mute
// of the microphone is the microphone's alone. ok=false when a read failed.
func SpaceVisible(s Space, userID string) (visible bool, ok bool) {
	if userID == s.HostUserID {
		return true, true
	}
	muted, ok := HostVideoMuted(s.SpaceID, userID)
	if !ok {
		return false, false
	}
	if muted {
		return false, true
	}
	_, onStage, ok := StageOf(s.SpaceID, userID)
	if !ok {
		return false, false
	}
	return onStage, true
}

// SyncSpaceAudio sets the SFU to what SpaceAudible says, for one person.
func SyncSpaceAudio(s Space, userID string) error {
	return syncSpaceMedia(s, userID, "audio", SpaceAudible, WebRTCMute)
}

// SyncSpaceVideo sets the SFU to what SpaceVisible says, for one person.
func SyncSpaceVideo(s Space, userID string) error {
	return syncSpaceMedia(s, userID, "video", SpaceVisible, WebRTCMuteVideo)
}

// SyncSpaceMedia sets both, for a change to who may be heard and seen alike:
// the stage changed. A seat taken is not one of these writers: the admission
// states both (AdmitToSpace).
func SyncSpaceMedia(s Space, userID string) error {
	if err := SyncSpaceAudio(s, userID); err != nil {
		return err
	}
	return SyncSpaceVideo(s, userID)
}

// syncSpaceMedia sets one kind of a person's media at the SFU to what the
// Space allows. It is idempotent: every writer that changes it calls it after
// its commit, and a retry of that writer calls it again.
//
// Two writers racing (a moderator's mute and a stage change) could each read
// before the other's commit, and the later to reach the SFU would set what was
// true before: every set is checked by a second read, and set again until the
// read agrees. The last set anyone makes is then checked against every commit
// before it, and a commit after it has its own writer's set after it.
func syncSpaceMedia(s Space, userID, kind string, allowed func(Space, string) (bool, bool),
	mute func(room, userID string, muted bool) bool) error {
	on, ok := allowed(s, userID)
	if !ok {
		return fmt.Errorf("space %s: could not read whether the %s of %s goes out", s.SpaceID, kind, userID)
	}
	for i := 0; i < spaceMediaRounds; i++ {
		if !mute(s.SpaceID, userID, !on) {
			return fmt.Errorf("space %s: the SFU did not take the %s of %s (on=%t)", s.SpaceID, kind, userID, on)
		}
		now, ok := allowed(s, userID)
		if !ok {
			return fmt.Errorf("space %s: could not check whether the %s of %s goes out", s.SpaceID, kind, userID)
		}
		if now == on {
			return nil
		}
		on = now
	}
	return fmt.Errorf("space %s: whether the %s of %s goes out kept changing", s.SpaceID, kind, userID)
}

// spaceMediaRounds bounds syncSpaceMedia's checks: a decision changing under
// it more than twice in a row is said rather than chased (each change is paced
// at a second, so it is never more than a race).
const spaceMediaRounds = 3

// spaceAdmissionSeconds is how long a seat's admission lasts: to the Space's
// time limit and a minute past it (the room closes with the Space), else the
// gateway's longest — a Space longer than that is admitted again by its next
// space.join (`kicked admission_expired` brings the device back through it).
func spaceAdmissionSeconds(s Space, now time.Time) int64 {
	if s.EndsAt != "" {
		if ends, err := time.Parse("2006-01-02T15:04:05.000Z", s.EndsAt); err == nil {
			left := int64(ends.Sub(now).Seconds()) + 60
			if left < 60 {
				left = 60
			}
			if left < MaxWebRTCAdmissionSeconds {
				return left
			}
		}
	}
	return MaxWebRTCAdmissionSeconds
}

// AdmitToSpace admits the device holding a seat to the Space's room — its
// session, `sessionDeviceID`, and no other session of the account — already
// muted as far as the Space says: the admission and both mutes are one call
// (`webrtc_admit_with_mutes`), so a listener's device has
// nothing forwarded from its first packet, and none of it is heard or seen
// between an admission and a mute after it.
//
// What is stated is what the Space says now (SpaceAudible, SpaceVisible: a
// moderator's mute, the stage). It is read BEFORE the admission — a read that
// fails admits nobody — and again after it: two writers racing (a mute or a
// stage change landing between this read and the admission) could each read
// before the other's commit, and the later to reach the SFU would state what
// was true before. The writer syncs the SFU after its own commit, and the
// check here covers the other order: when the Space no longer says what the
// admission stated, the device is admitted again with what it says, until the
// read agrees (admitting again is safe, and extends it). A decision that keeps
// changing is said, not chased (spaceMediaRounds).
//
// The seat is read again after the admission: a removal or a leave whose
// commit landed after this device's seat, with its kick before this admission
// (which lifts a kick), would leave a device with no seat admitted. Either the
// removal's commit precedes that read, which kicks here, or it follows it, and
// its own kick follows this admission.
func AdmitToSpace(s Space, userID, deviceID, sessionDeviceID string) (WebRTCAdmission, error) {
	if sessionDeviceID == "" {
		return WebRTCAdmission{}, fmt.Errorf("space %s: %s's seat names no session to admit", s.SpaceID, userID)
	}
	a, err := admitWithSpaceMutes(s, userID, sessionDeviceID)
	if err != nil {
		return a, err
	}
	seat, ok := SeatOf(s.SpaceID, userID, deviceID)
	if !ok {
		// Admitted, and the seat unread: not left admitted on that.
		return a, takeBackAdmission(s, userID, sessionDeviceID,
			fmt.Errorf("space %s: could not check the seat of %s", s.SpaceID, userID))
	}
	if !seat.Held || seat.SessionDeviceID != sessionDeviceID {
		if !WebRTCKickDevice(s.SpaceID, userID, sessionDeviceID) {
			return a, fmt.Errorf("space %s: the SFU did not remove a device of %s", s.SpaceID, userID)
		}
		return a, fmt.Errorf("space %s: a device of %s: %w", s.SpaceID, userID, ErrSeatLostWhileAdmitted)
	}
	return a, nil
}

// spaceMediaOf is whether the SFU forwards userID's audio and video, as the
// Space says now. ok=false when a read failed.
func spaceMediaOf(s Space, userID string) (audible, visible bool, ok bool) {
	audible, ok = SpaceAudible(s, userID)
	if !ok {
		return false, false, false
	}
	visible, ok = SpaceVisible(s, userID)
	if !ok {
		return false, false, false
	}
	return audible, visible, true
}

// admitWithSpaceMutes admits the session with the mutes the Space says, and
// admits again until a read after the admission agrees with what it stated.
//
// An error never leaves the device admitted: once an admission may have
// landed, its mutes may be stale (a host mute that committed and synced between
// the read and the admission was overwritten), and a modified client ignores
// the error it is answered and stays connected. Any error after the host was
// asked — its 0 included, which can follow the commit — takes the admission
// back (takeBackAdmission) before it is returned.
func admitWithSpaceMutes(s Space, userID, sessionDeviceID string) (WebRTCAdmission, error) {
	a, admitted, err := admitRounds(s, userID, sessionDeviceID)
	if err != nil && admitted {
		return a, takeBackAdmission(s, userID, sessionDeviceID, err)
	}
	return a, err
}

// admitRounds is admitWithSpaceMutes' rounds; admitted is whether an admission
// of this session may have landed in them (the host was asked), whatever
// followed.
func admitRounds(s Space, userID, sessionDeviceID string) (a WebRTCAdmission, admitted bool, err error) {
	audible, visible, ok := spaceMediaOf(s, userID)
	if !ok {
		return a, false, fmt.Errorf("space %s: could not read whether the audio and video of %s go out", s.SpaceID, userID)
	}
	for i := 0; i < spaceMediaRounds; i++ {
		next, asked, err := WebRTCAdmitWithMutes(s.SpaceID, userID, sessionDeviceID,
			spaceAdmissionSeconds(s, time.UnixMilli(NowMillis()).UTC()), !audible, !visible)
		// A 0 usually records nothing, an earlier round's admission stands, and
		// an answer that was an error is still an admission: whichever, the
		// host was asked, and the caller takes the session out on an error.
		admitted = admitted || asked
		if err != nil {
			return a, admitted, err
		}
		a = next
		nowAudible, nowVisible, ok := spaceMediaOf(s, userID)
		if !ok {
			return a, admitted, fmt.Errorf("space %s: could not check whether the audio and video of %s go out", s.SpaceID, userID)
		}
		if nowAudible == audible && nowVisible == visible {
			return a, admitted, nil
		}
		audible, visible = nowAudible, nowVisible
	}
	return a, admitted, fmt.Errorf("space %s: whether the audio and video of %s go out kept changing", s.SpaceID, userID)
}

// takeBackAdmission removes the session an admission may have let in, for the
// error cause that followed it, and returns cause. When the kick itself fails
// the device may still be admitted, and the error says both facts.
func takeBackAdmission(s Space, userID, sessionDeviceID string, cause error) error {
	if !WebRTCKickDevice(s.SpaceID, userID, sessionDeviceID) {
		return fmt.Errorf("%w; and the SFU did not remove the session of %s that was admitted: it may still be admitted", cause, userID)
	}
	return cause
}

// ErrSeatLostWhileAdmitted — AdmitToSpace found the seat freed after it
// admitted the device, and took the admission back. Not a failure of the room:
// the device is out, as its seat is.
var ErrSeatLostWhileAdmitted = errors.New("lost its seat while being admitted")

// KickFromSpaceRoom closes every connection of userID to the Space's room and
// revokes their admission.
func KickFromSpaceRoom(s Space, userID string) error {
	if !WebRTCKick(s.SpaceID, userID) {
		return fmt.Errorf("space %s: the SFU did not remove %s", s.SpaceID, userID)
	}
	return nil
}

// SettleRoom settles the freed seats of userID: the SFU lets go each device
// whose seat is freed — that device's session alone, so a device leaving while
// another of the person's still sits there leaves it seated — and the freed
// seats it read are recorded settled. Run after the commit that freed a seat:
// a join that took a seat before it is held, one after it holds a new seat,
// and either way what is read here is the truth. A kick that fails leaves the
// seat owed, for space-reap.
//
// What is owed comes from ONE read, and only the seats owed in it are marked,
// each by its own `left_at`: a seat freed after the read — or taken again and
// freed again — belongs to the writer that freed it, and stays owed until that
// writer settles it. A seat taken again since the read (its mark changes
// nothing) may have been admitted before this kick reached the SFU, which then
// took it out: it is admitted again.
//
// A seat from before 0146 names no session: the admission it was given was
// the person's (every device), and only the person's kick revokes it.
func SettleRoom(s Space, userID string) error {
	var seats []struct {
		SeatKey         string  `json:"seat_key"`
		LeftAt          *string `json:"left_at"`
		SessionDeviceID *string `json:"session_device_id"`
	}
	if !DBQueryInto(
		`SELECT seat_key, left_at, session_device_id FROM space_participants
		 WHERE space_id = ? AND user_id = ? AND left_at IS NOT NULL AND released_at IS NULL`,
		[]interface{}{s.SpaceID, userID}, &seats,
	) {
		return fmt.Errorf("space %s: could not read the seats of %s", s.SpaceID, userID)
	}
	for _, seat := range seats {
		if seat.LeftAt == nil {
			return fmt.Errorf("space %s: a freed seat of %s was read with no left_at", s.SpaceID, userID)
		}
		if seat.SessionDeviceID == nil || *seat.SessionDeviceID == "" {
			if err := KickFromSpaceRoom(s, userID); err != nil {
				return err
			}
		} else if !WebRTCKickDevice(s.SpaceID, userID, *seat.SessionDeviceID) {
			return fmt.Errorf("space %s: the SFU did not remove a device of %s", s.SpaceID, userID)
		}
		marked, err := DBExecuteV2(
			`UPDATE space_participants SET released_at = `+NowSQL+`
			 WHERE space_id = ? AND seat_key = ? AND left_at = ? AND released_at IS NULL`,
			[]interface{}{s.SpaceID, seat.SeatKey, *seat.LeftAt},
		)
		if err != nil {
			return fmt.Errorf("space %s: %s settled, not recorded: %w", s.SpaceID, userID, err)
		}
		if marked == 0 {
			if err := readmitIfHeld(s, userID, seat.SeatKey); err != nil {
				return err
			}
		}
	}
	return nil
}

// readmitIfHeld admits again the device of a seat taken again while it was
// being let go: its join admitted it, and the kick that followed took it out.
// Through AdmitToSpace, which reads the seat again after the admission — a
// leave landing in between, its kick before this admission, is kicked there —
// and sets what is heard and seen.
func readmitIfHeld(s Space, userID, seatKey string) error {
	var rows []struct {
		DeviceID        string  `json:"device_id"`
		SessionDeviceID *string `json:"session_device_id"`
	}
	if !DBQueryInto(
		`SELECT device_id, session_device_id FROM space_participants
		 WHERE space_id = ? AND seat_key = ? AND left_at IS NULL`,
		[]interface{}{s.SpaceID, seatKey}, &rows,
	) {
		return fmt.Errorf("space %s: could not read whether a seat of %s was taken again", s.SpaceID, userID)
	}
	if len(rows) == 0 || rows[0].SessionDeviceID == nil || *rows[0].SessionDeviceID == "" {
		return nil
	}
	_, err := AdmitToSpace(s, userID, rows[0].DeviceID, *rows[0].SessionDeviceID)
	// Freed again meanwhile and let go there: nothing more is owed here, and
	// the person's other owed seats are settled on.
	if errors.Is(err, ErrSeatLostWhileAdmitted) {
		return nil
	}
	return err
}

// SettleSpaceRoom settles everyone in the Space with a freed seat owed — after
// its end, every person who was in it. A person settled is a step; one that
// fails is said, and the rest go on.
func SettleSpaceRoom(s Space) error {
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if !DBQueryInto(
		`SELECT DISTINCT user_id FROM space_participants
		 WHERE space_id = ? AND left_at IS NOT NULL AND released_at IS NULL`,
		[]interface{}{s.SpaceID}, &rows,
	) {
		return fmt.Errorf("space %s: could not read who is owed a release", s.SpaceID)
	}
	failed := 0
	for _, r := range rows {
		if err := SettleRoom(s, r.UserID); err != nil {
			LogError("SettleSpaceRoom: " + err.Error())
			failed++
		}
	}
	if failed > 0 {
		return fmt.Errorf("space %s: %d of %d not let go by the SFU", s.SpaceID, failed, len(rows))
	}
	return nil
}
