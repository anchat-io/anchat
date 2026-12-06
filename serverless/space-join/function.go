// space-join — handler for the `space.join` op.
//
// Takes a seat in a live Space for one device of the caller — a device of
// their account, checked against the account's devices. Any member of the
// group may join, FREE included: the host's tier set the limits. The seat cap
// counts USERS and holds the host's seat for the host, so members filling the
// rest can never lock the host out; a second device of one account takes no
// second seat (at most SpaceDevicesPerUser of them). Both are held in the
// INSERT itself, so two joins racing for the last seat cannot both get it. A
// user the host removed cannot come back to that Space, and a device removed
// from the account takes no seat even when its removal lands between the
// standing check and the INSERT.
//
// The answer is everything the joining device draws: the Space and who holds a
// seat, its own seat_key included, and every moderator's decision on record, the
// microphone's and the camera's. The
// seat is what admits the device to the Space's room at the SFU — its session,
// the gateway's `did`, never every session of the account (`AdmitToSpace`, the
// namespace requiring admission): a device with no seat is not let in, and
// only who the Space lets speak is heard, and seen.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	SpaceID  string `json:"space_id"`
	DeviceID string `json:"device_id"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.SpaceID == "" || req.DeviceID == "" {
		oh.AckError("VALIDATION_FAILED", "space_id and device_id required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	s, found, ok := oh.LoadSpace(req.SpaceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the Space", true)
		return
	}
	if !found {
		oh.AckError("NOT_FOUND", "no such Space", false)
		return
	}
	if role, ok := oh.GroupRole(s.ConversationID, caller); !ok {
		oh.AckError("STORAGE_ERROR", "could not read group membership", true)
		return
	} else if role == "" {
		oh.AckError("AUTH_FORBIDDEN", "only members of the group join its Space", false)
		return
	}
	// The device, bound to this session (oh.RequireActiveDevice): the seat
	// admits that session, and no other of the account.
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}
	session := oh.CallerDeviceID()
	if s.Live == 0 {
		oh.AckError("SPACE_ENDED", "this Space has ended", false)
		return
	}
	mine, ok := oh.SeatOf(s.SpaceID, caller, req.DeviceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read this device's seat", true)
		return
	}
	if mine.Held {
		// Already in: announce nothing — a join repeated is not news to anyone
		// — but it is a sign of life, as a heartbeat is: an app relaunched
		// after a long pause must not lose the seat it is sitting in to the
		// next space-reap.
		if _, err := oh.DBExecuteV2(
			`UPDATE space_participants SET last_seen_at = `+oh.NowSQL+`, session_device_id = ?
			 WHERE space_id = ? AND user_id = ? AND device_id = ? AND left_at IS NULL`,
			[]interface{}{session, s.SpaceID, caller, req.DeviceID},
		); err != nil {
			oh.AckDBError("space-join: refresh failed", err)
			return
		}
		// The device sits there through a new session now (its hardware key
		// replaced and bound again): the old one is let go.
		if mine.SessionDeviceID != "" && mine.SessionDeviceID != session &&
			!oh.WebRTCKickDevice(s.SpaceID, caller, mine.SessionDeviceID) {
			oh.LogError("space-join: the SFU did not let the seat's old session go, space=" + s.SpaceID)
			oh.AckError("SERVICE_UNAVAILABLE", "the call room could not let you in right now", true)
			return
		}
		answer(s, caller, req.DeviceID, session, mine.SeatKey, true)
		return
	}
	if mine.Kicked {
		oh.AckError("KICKED", "you were removed from this Space", false)
		return
	}
	if mine.JustLeft {
		oh.AckError("RATE_LIMITED", "wait a moment before joining again", true)
		return
	}
	seats, ok := oh.SpaceSeatsOf(s.SpaceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the Space's seats", true)
		return
	}
	if code, msg := oh.SeatRefusal(s, seats, caller, mine.SeatKey); code != "" {
		oh.AckError(code, msg, false)
		return
	}
	// A seat taken again through a new session (the device's hardware key
	// replaced): its old session is let go first, while the seat still names
	// it — written over, a kick it was still owed would be lost with it.
	if mine.Found && mine.SessionDeviceID != "" && mine.SessionDeviceID != session &&
		!oh.WebRTCKickDevice(s.SpaceID, caller, mine.SessionDeviceID) {
		oh.LogError("space-join: the SFU did not let the seat's old session go, space=" + s.SpaceID)
		oh.AckError("SERVICE_UNAVAILABLE", "the call room could not let you in right now", true)
		return
	}
	seatKey := mine.SeatKey
	if !mine.Found {
		if seatKey, ok = oh.NewSeatKey(); !ok {
			oh.AckError("SERVER_ERROR", "could not draw a seat key", true)
			return
		}
	}

	// The person's stage, for this seat to carry: a device joining while they
	// are on the stage is on it too. The same values go in the event, so every
	// member's copy of this seat is the server's — written in commit order, a
	// stage change landing between this read and the insert is mirrored too.
	onStageAt, stageChangedAt, ok := oh.PersonStage(s.SpaceID, caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the stage", true)
		return
	}

	joinedAt := oh.NowIso()
	ops := []oh.DBOp{oh.Exec(
		`INSERT INTO space_participants
		    (space_id, seat_key, user_id, device_id, joined_at, last_seen_at,
		     on_stage_at, stage_changed_at, session_device_id)
		 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
		 WHERE EXISTS (SELECT 1 FROM spaces
		               WHERE space_id = ? AND ended_at IS NULL
		                 AND (ends_at IS NULL OR ends_at > `+oh.NowSQL+`))
		   AND NOT EXISTS (SELECT 1 FROM space_participants
		                   WHERE space_id = ? AND user_id = ? AND kicked_at IS NOT NULL)
		   -- A device removed from the account takes no seat: one that
		   -- passed RequireActiveDevice just before the revoke committed cannot
		   -- seat itself after the revoke's seats read, which frees only the
		   -- seats held by then.
		   AND NOT EXISTS (SELECT 1 FROM revoked_devices
		                   WHERE user_id = ? AND device_id = ?)
		   AND (SELECT COUNT(*) FROM space_participants
		        WHERE space_id = ? AND user_id = ? AND left_at IS NULL AND seat_key <> ?) < ?
		   AND (? = 0 OR ? = ?
		        OR ? IN (SELECT user_id FROM space_participants
		                 WHERE space_id = ? AND left_at IS NULL)
		        OR (SELECT COUNT(DISTINCT user_id) FROM space_participants
		            WHERE space_id = ? AND left_at IS NULL AND user_id <> ?) < ? - 1)
		   -- The person's stage is still what was read: a stage change landing
		   -- in between would otherwise be undone by this seat (or let it
		   -- carry a stale place past the stage's limit).
		   AND COALESCE((SELECT MAX(on_stage_at) FROM space_participants
		                 WHERE space_id = ? AND user_id = ? AND left_at IS NULL), '') = COALESCE(?, '')
		   AND COALESCE((SELECT MAX(stage_changed_at) FROM space_participants
		                 WHERE space_id = ? AND user_id = ? AND left_at IS NULL), '') = COALESCE(?, '')
		 ON CONFLICT(space_id, user_id, device_id) DO UPDATE SET
		    joined_at = excluded.joined_at,
		    last_seen_at = excluded.last_seen_at,
		    left_at = NULL,
		    released_at = NULL,
		    on_stage_at = excluded.on_stage_at,
		    stage_changed_at = excluded.stage_changed_at,
		    session_device_id = excluded.session_device_id
		 WHERE space_participants.kicked_at IS NULL
		   AND space_participants.left_at IS NOT NULL
		   AND space_participants.left_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 seconds')`,
		s.SpaceID, seatKey, caller, req.DeviceID, joinedAt, joinedAt, onStageAt, stageChangedAt, session,
		s.SpaceID,
		s.SpaceID, caller,
		caller, req.DeviceID,
		s.SpaceID, caller, seatKey, oh.SpaceDevicesPerUser,
		s.MaxParticipants, caller, s.HostUserID,
		caller, s.SpaceID,
		s.SpaceID, s.HostUserID, s.MaxParticipants,
		s.SpaceID, caller, onStageAt,
		s.SpaceID, caller, stageChangedAt,
	)}
	applied, err := oh.SpaceCommit(s.ConversationID, ops,
		`EXISTS (SELECT 1 FROM space_participants
		         WHERE space_id = ? AND seat_key = ? AND joined_at = ? AND left_at IS NULL)`,
		[]interface{}{s.SpaceID, seatKey, joinedAt},
		"space.participant_joined",
		map[string]interface{}{
			"space_id":        s.SpaceID,
			"conversation_id": s.ConversationID,
			"user_id":         caller,
			"seat_key":        seatKey,
			"joined_at":       joinedAt,
			// The person's stage, which this seat takes (null = off it).
			"on_stage_at":      onStageAt,
			"stage_changed_at": stageChangedAt,
		})
	if err != nil {
		oh.AckDBError("space-join: commit failed", err)
		return
	}
	if !applied {
		// The seat did not land. Say why, from what is there now; a read that
		// fails says so rather than guess.
		s2, _, ok1 := oh.LoadSpace(s.SpaceID)
		seats2, ok2 := oh.SpaceSeatsOf(s.SpaceID)
		mine2, ok3 := oh.SeatOf(s.SpaceID, caller, req.DeviceID)
		if !ok1 || !ok2 || !ok3 {
			oh.AckError("STORAGE_ERROR", "could not tell why the seat did not land", true)
			return
		}
		if s2.Live == 0 {
			oh.AckError("SPACE_ENDED", "this Space has ended", false)
			return
		}
		if mine2.Held {
			// The same device's other join got there first: the seat is ours.
			answer(s, caller, req.DeviceID, session, mine2.SeatKey, true)
			return
		}
		if mine2.JustLeft {
			oh.AckError("RATE_LIMITED", "wait a moment before joining again", true)
			return
		}
		if code, msg := oh.SeatRefusal(s2, seats2, caller, mine2.SeatKey); code != "" {
			oh.AckError(code, msg, false)
			return
		}
		onStage2, changed2, ok4 := oh.PersonStage(s.SpaceID, caller)
		if !ok4 {
			oh.AckError("STORAGE_ERROR", "could not tell why the seat did not land", true)
			return
		}
		if !sameStage(onStageAt, onStage2) || !sameStage(stageChangedAt, changed2) {
			// The stage changed for this person while the seat was taken.
			oh.AckError("RATE_LIMITED", "the stage changed a moment ago — try again", true)
			return
		}
		// The device was removed from the account after its standing was read
		// (the insert refuses a recorded device): said by name, from its
		// standing now.
		if !oh.RequireActiveDevice(caller, req.DeviceID) {
			return
		}
		oh.LogError("space-join: seat did not land with no refusal, space=" + s.SpaceID)
		oh.AckError("SERVER_ERROR", "the seat did not land", false)
		return
	}
	answer(s, caller, req.DeviceID, session, seatKey, false)
}

// answer is what a joined device draws: the Space, its own seat, every seat
// held and every mute on record (microphone and camera, each its own list) —
// once the room has admitted the device's
// session. A retry of a join that landed answers here too, and admits again
// (it extends the admission).
func answer(s oh.Space, caller, deviceID, session, seatKey string, deduped bool) {
	admission, err := oh.AdmitToSpace(s, caller, deviceID, session)
	if err != nil {
		// The seat stands; the room did not take the person. Said so, and
		// retried: the next join finds the seat and admits again.
		oh.LogError("space-join: " + err.Error())
		oh.AckError("SERVICE_UNAVAILABLE", "the call room could not let you in right now", true)
		return
	}
	readAt := oh.NowIso() // before the read: a device keeps nothing older than this list
	held, ok := oh.SpaceHeldSeatsOf(s.SpaceID)
	if !ok {
		// The seat is ours; only the list of who else is there failed to read.
		// Said, not papered over with an empty list that would read as "alone".
		oh.LogError("space-join: seats read failed for " + s.SpaceID)
	}
	mutes, mutesOK := oh.SpaceMutesOf(s.SpaceID)
	if !mutesOK {
		oh.LogError("space-join: mutes read failed for " + s.SpaceID)
	}
	// The camera decisions are a list of their own: a person can be
	// muted and seen, or heard and not seen, and a device that could not read
	// one list is told so about that list alone.
	videoMutes, videoMutesOK := oh.SpaceVideoMutesOf(s.SpaceID)
	if !videoMutesOK {
		oh.LogError("space-join: camera decisions read failed for " + s.SpaceID)
	}
	oh.AckOk(map[string]interface{}{
		"space":          oh.SpaceRow(s),
		"seat_key":       seatKey,
		"seats":          held,
		"seats_ok":       ok,
		"mutes":          mutes,
		"mutes_ok":       mutesOK,
		"video_mutes":    videoMutes,
		"video_mutes_ok": videoMutesOK,
		"read_at":        readAt,
		"admission":      admission,
		"deduped":        deduped,
	})
}

// sameStage compares two stage values as PersonStage gives them (nil or a time).
func sameStage(a, b interface{}) bool {
	as, _ := a.(string)
	bs, _ := b.(string)
	return as == bs
}
