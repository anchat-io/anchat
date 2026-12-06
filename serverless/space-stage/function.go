// space-stage — handler for the `space.stage` op.
//
// The host, or an OWNER/ADMIN of the group, brings a participant up to the
// stage or takes them down: every member hears `space.stage`, so a device that
// joins later — or the host's own after a restart — draws the stage as it is.
// On the stage a participant may open their own microphone and camera; nothing
// opens for them. The SFU forwards the audio of the host and the stage only
//unless a moderator muted them, and their video
// only — SyncSpaceMedia: a listener is neither heard nor
// seen, against a modified client too. A change the SFU did
// not take is said, retryable: the retry finds it made and tells the SFU again.
// The host is always on it and is not moved. At most SpaceStageSeats people
// besides the host (STAGE_FULL), and one person's place
// changes at most once a second (RATE_LIMITED): each change is announced to
// every member.
//
// The stage is held on the seats (migration 0089): every seat the person holds
// goes up or down together, a seat that joins later takes the person's stage
// with it (space-join), and it ends with the last seat — leaving, removal and
// the end take a person off the stage without a word from here.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	SpaceID      string `json:"space_id"`
	TargetUserID string `json:"target_user_id"`
	OnStage      bool   `json:"on_stage"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.SpaceID == "" || req.TargetUserID == "" {
		oh.AckError("VALIDATION_FAILED", "space_id and target_user_id required", false)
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
	if may, ok := oh.Moderates(s, caller); !ok {
		oh.AckError("STORAGE_ERROR", "could not read group membership", true)
		return
	} else if !may {
		oh.AckError("AUTH_FORBIDDEN", "only the host or a group admin changes the stage", false)
		return
	}
	if req.TargetUserID == s.HostUserID {
		oh.AckError("VALIDATION_FAILED", "the host is always on the stage", false)
		return
	}
	if s.Live == 0 {
		oh.AckError("SPACE_ENDED", "this Space has ended", false)
		return
	}
	seated, onStage, ok := oh.StageOf(s.SpaceID, req.TargetUserID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the stage", true)
		return
	}
	if !seated {
		oh.AckError("NOT_FOUND", "that person is not in this Space", false)
		return
	}
	if onStage == req.OnStage {
		staged(s, req.TargetUserID, req.OnStage, true)
		return
	}

	at := oh.NowIso()
	// The person's state and pace are decided over ALL their held seats, and
	// every held seat is written: a device that joined later carries the
	// person's stage already (space-join), so the seats never disagree.
	// SQLite evaluates a WHERE with a subquery on the same table for every row
	// before writing any (two-pass UPDATE), so the person-level conditions see
	// the seats as they were.
	const paced = `NOT EXISTS (SELECT 1 FROM space_participants
	                WHERE space_id = ? AND user_id = ? AND left_at IS NULL
	                  AND stage_changed_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 seconds'))`
	var onStageAt interface{}
	var op oh.DBOp
	var guard string
	var guardArgs []interface{}
	if req.OnStage {
		onStageAt = at
		// Brought up, their raised hand has been answered: it comes down with
		// it, on every device's copy too (applySpaceStage does the same).
		op = oh.Exec(
			`UPDATE space_participants SET on_stage_at = ?, stage_changed_at = ?,
			        hand_raised_at = NULL, hand_changed_at = ?
			 WHERE space_id = ? AND user_id = ? AND left_at IS NULL AND kicked_at IS NULL
			   AND NOT EXISTS (SELECT 1 FROM space_participants
			                   WHERE space_id = ? AND user_id = ? AND left_at IS NULL
			                     AND on_stage_at IS NOT NULL)
			   AND `+paced+`
			   AND EXISTS (SELECT 1 FROM spaces
			               WHERE space_id = ? AND ended_at IS NULL
			                 AND (ends_at IS NULL OR ends_at > `+oh.NowSQL+`))
			   AND (SELECT COUNT(DISTINCT user_id) FROM space_participants
			        WHERE space_id = ? AND left_at IS NULL AND on_stage_at IS NOT NULL
			          AND user_id NOT IN (?, ?)) < ?`,
			at, at, at, s.SpaceID, req.TargetUserID,
			s.SpaceID, req.TargetUserID,
			s.SpaceID, req.TargetUserID,
			s.SpaceID,
			s.SpaceID, s.HostUserID, req.TargetUserID, oh.SpaceStageSeats,
		)
		// What THIS call wrote: another moderator's opposite change in the
		// same millisecond carries the same time, not the same state.
		guard = `EXISTS (SELECT 1 FROM space_participants
		         WHERE space_id = ? AND user_id = ? AND stage_changed_at = ? AND on_stage_at = ?)`
		guardArgs = []interface{}{s.SpaceID, req.TargetUserID, at, at}
	} else {
		op = oh.Exec(
			`UPDATE space_participants SET on_stage_at = NULL, stage_changed_at = ?
			 WHERE space_id = ? AND user_id = ? AND left_at IS NULL
			   AND EXISTS (SELECT 1 FROM space_participants
			               WHERE space_id = ? AND user_id = ? AND left_at IS NULL
			                 AND on_stage_at IS NOT NULL)
			   AND `+paced,
			at, s.SpaceID, req.TargetUserID,
			s.SpaceID, req.TargetUserID,
			s.SpaceID, req.TargetUserID,
		)
		guard = `EXISTS (SELECT 1 FROM space_participants
		         WHERE space_id = ? AND user_id = ? AND stage_changed_at = ? AND on_stage_at IS NULL)`
		guardArgs = []interface{}{s.SpaceID, req.TargetUserID, at}
	}
	applied, err := oh.SpaceCommit(s.ConversationID, []oh.DBOp{op}, guard, guardArgs,
		"space.stage",
		map[string]interface{}{
			"space_id":        s.SpaceID,
			"conversation_id": s.ConversationID,
			"user_id":         req.TargetUserID,
			"on_stage_at":     onStageAt, // null = taken off the stage
			// Orders a change a device hears twice — here and in a join
			// answer's list — by when it happened, not by arrival.
			"stage_changed_at": at,
			"by_user_id":       caller,
		})
	if err != nil {
		oh.AckDBError("space-stage: commit failed", err)
		return
	}
	if !applied {
		// Say why, from what is there now; a read that fails says so.
		s2, _, ok1 := oh.LoadSpace(s.SpaceID)
		seated2, onStage2, ok2 := oh.StageOf(s.SpaceID, req.TargetUserID)
		others, ok3 := oh.StageCount(s, req.TargetUserID)
		if !ok1 || !ok2 || !ok3 {
			oh.AckError("STORAGE_ERROR", "could not tell why the stage did not change", true)
			return
		}
		if s2.Live == 0 {
			oh.AckError("SPACE_ENDED", "this Space has ended", false)
			return
		}
		if !seated2 {
			oh.AckError("NOT_FOUND", "that person is not in this Space", false)
			return
		}
		if onStage2 == req.OnStage {
			// Another moderator's identical change got there first.
			staged(s, req.TargetUserID, req.OnStage, true)
			return
		}
		if req.OnStage && others >= oh.SpaceStageSeats {
			oh.AckError("STAGE_FULL", "the stage is full", false)
			return
		}
		oh.AckError("RATE_LIMITED", "that person's place changed a moment ago", true)
		return
	}
	staged(s, req.TargetUserID, req.OnStage, false)
}

// staged sets whether the person is heard and seen to what the stage now
// says, and answers.
func staged(s oh.Space, target string, onStage, deduped bool) {
	if err := oh.SyncSpaceMedia(s, target); err != nil {
		oh.LogError("space-stage: " + err.Error())
		oh.AckError("SERVICE_UNAVAILABLE", "the call room did not take the stage yet", true)
		return
	}
	out := map[string]interface{}{"space_id": s.SpaceID, "user_id": target, "on_stage": onStage}
	if deduped {
		out["deduped"] = true
	}
	oh.AckOk(out)
}
