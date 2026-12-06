// space-kick — handler for the `space.kick` op.
//
// The host, or an OWNER/ADMIN of the group, removes a participant from the
// Space: every seat of theirs is freed, and space-join refuses them for the
// rest of that Space (KICKED). The SFU closes every connection of theirs to
// the room and revokes their admission (`webrtc_kick`, SettleRoom after the
// commit, and on a retry), so it holds against a modified client too; their
// app leaves the room when it hears `space.kicked`. A kick the SFU did not
// take is owed on the freed seats and space-reap tries it again; the answer
// says so (`released: false`). The host cannot be removed, and nobody removes
// themself — that is leaving.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	SpaceID      string `json:"space_id"`
	TargetUserID string `json:"target_user_id"`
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
		oh.AckError("AUTH_FORBIDDEN", "only the host or a group admin removes people", false)
		return
	}
	if req.TargetUserID == s.HostUserID {
		oh.AckError("AUTH_FORBIDDEN", "the host cannot be removed", false)
		return
	}
	if req.TargetUserID == caller {
		oh.AckError("VALIDATION_FAILED", "leave the Space instead", false)
		return
	}
	seats, ok := oh.SpaceSeatsOf(s.SpaceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the Space's seats", true)
		return
	}
	if oh.WasKicked(seats, req.TargetUserID) {
		// A retry of a removal that landed.
		removed(s, req.TargetUserID, true)
		return
	}
	if s.Live == 0 {
		oh.AckError("SPACE_ENDED", "this Space has ended", false)
		return
	}
	at := oh.NowIso()
	ops := []oh.DBOp{oh.Exec(
		`UPDATE space_participants
		 SET left_at = COALESCE(left_at, ?), kicked_at = ?, hand_raised_at = NULL, on_stage_at = NULL
		 WHERE space_id = ? AND user_id = ? AND kicked_at IS NULL`,
		at, at, s.SpaceID, req.TargetUserID,
	)}
	applied, err := oh.SpaceCommit(s.ConversationID, ops,
		`EXISTS (SELECT 1 FROM space_participants
		         WHERE space_id = ? AND user_id = ? AND kicked_at = ?)`,
		[]interface{}{s.SpaceID, req.TargetUserID, at},
		"space.kicked",
		map[string]interface{}{
			"space_id":        s.SpaceID,
			"conversation_id": s.ConversationID,
			"target_user_id":  req.TargetUserID,
			"by_user_id":      caller,
			"kicked_at":       at,
		})
	if err != nil {
		oh.AckDBError("space-kick: commit failed", err)
		return
	}
	if !applied {
		// Another moderator's removal may have landed between the read and
		// this write; say which, from what is there now.
		s2, _, ok1 := oh.LoadSpace(s.SpaceID)
		seats2, ok2 := oh.SpaceSeatsOf(s.SpaceID)
		if !ok1 || !ok2 {
			oh.AckError("STORAGE_ERROR", "could not tell why the removal did not land", true)
			return
		}
		if oh.WasKicked(seats2, req.TargetUserID) {
			removed(s, req.TargetUserID, true)
			return
		}
		if s2.Live == 0 {
			oh.AckError("SPACE_ENDED", "this Space has ended", false)
			return
		}
		oh.AckError("NOT_FOUND", "that person is not in this Space", false)
		return
	}
	removed(s, req.TargetUserID, false)
}

// removed lets the person go from the room and answers. The removal stands
// either way: a kick that failed is owed, and space-reap tries it again.
func removed(s oh.Space, target string, deduped bool) {
	released := true
	if err := oh.SettleRoom(s, target); err != nil {
		oh.LogError("space-kick: " + err.Error())
		released = false
	}
	out := map[string]interface{}{"space_id": s.SpaceID, "kicked": target, "released": released}
	if deduped {
		out["deduped"] = true
	}
	oh.AckOk(out)
}
