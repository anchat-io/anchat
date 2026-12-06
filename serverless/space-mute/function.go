// space-mute — handler for the `space.mute` op.
//
// The host, or an OWNER/ADMIN of the group, turns off a participant's
// microphone (`kind: "mic"`) or camera (`kind: "camera"`), or lifts that
// decision (`muted: false`). The decision is the server's (`space_mutes`,
//`space_video_mutes`): the SFU stops
// forwarding the person's audio (`webrtc_mute`) or video (`webrtc_mute_video`),
// so it holds against a modified client too, and it holds until a moderator
// lifts it — leaving and joining again does not. Every member hears the
// decision (`space.muted` for the microphone, `space.video_muted` for the
// camera: two facts, two events); the person's own app closes its microphone
// or camera and says who did it. Lifting a decision gives back only what the
// Space allows: the host and the stage are heard and seen, a listener is not
// (SpaceAudible, SpaceVisible). Only the host mutes or unmutes the host's
// microphone; the host's camera is the host's own and takes no decision. One
// person's decision of a kind changes at most once a second (RATE_LIMITED):
// each change is announced to every member.
//
// One function for both kinds, not a sibling: who may decide, the race rule,
// the pacing and the retry are the same code for both, and the `space.mute` op
// already routes here. `kind` is required — an absent one is never read as the
// microphone.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	SpaceID      string `json:"space_id"`
	TargetUserID string `json:"target_user_id"`
	Kind         string `json:"kind"`
	Muted        *bool  `json:"muted"`
}

// what one kind of decision is, in the places the function touches it: its
// read, the SFU step and the event. The write and its guard are below
// (writeOf): a fixed pair of statements per kind, each spelled out there so
// they are known from the code (`pnpm db:lint:server`).
type decision struct {
	read      func(spaceID, userID string) (bool, bool)
	sync      func(oh.Space, string) error
	eventType string
}

var decisions = map[string]decision{
	"mic":    {read: oh.HostMuted, sync: oh.SyncSpaceAudio, eventType: "space.muted"},
	"camera": {read: oh.HostVideoMuted, sync: oh.SyncSpaceVideo, eventType: "space.video_muted"},
}

// writeOf is the write of a decision of one kind, and the guard that says THIS
// call's write landed. Another moderator's opposite decision in the same
// millisecond carries the same time, not the same state, so the guard names the
// state too.
func writeOf(kind string, s oh.Space, target string, muted bool, at, by string) (oh.DBOp, string) {
	if kind == "camera" {
		return oh.SpaceVideoMuteOp(s.SpaceID, target, muted, at, by),
			`EXISTS (SELECT 1 FROM space_video_mutes
		         WHERE space_id = ? AND user_id = ? AND changed_at = ? AND muted = ?)`
	}
	return oh.SpaceMuteOp(s.SpaceID, target, muted, at, by),
		`EXISTS (SELECT 1 FROM space_mutes
		         WHERE space_id = ? AND user_id = ? AND changed_at = ? AND muted = ?)`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.SpaceID == "" || req.TargetUserID == "" || req.Muted == nil {
		oh.AckError("VALIDATION_FAILED", "space_id, target_user_id and muted required", false)
		return
	}
	d, known := decisions[req.Kind]
	if !known {
		oh.AckError("VALIDATION_FAILED", "kind must be mic or camera", false)
		return
	}
	muted := *req.Muted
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
		oh.AckError("AUTH_FORBIDDEN", "only the host or a group admin mutes", false)
		return
	}
	if req.TargetUserID == s.HostUserID {
		if req.Kind == "camera" {
			// The host's camera is theirs: nobody decides it, themselves
			// included — a lock they put on it would be one only they lift.
			oh.AckError("AUTH_FORBIDDEN", "the host's camera is the host's own", false)
			return
		}
		if caller != s.HostUserID {
			oh.AckError("AUTH_FORBIDDEN", "only the host mutes the host", false)
			return
		}
	}
	if s.Live == 0 {
		oh.AckError("SPACE_ENDED", "this Space has ended", false)
		return
	}
	now, ok := d.read(s.SpaceID, req.TargetUserID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the mute", true)
		return
	}
	if now == muted {
		// Already so — a retry, or another moderator's identical decision.
		// The SFU is told again: a retry of a decision whose SFU step failed
		// lands here.
		heard(d, s, req.Kind, req.TargetUserID, muted, true)
		return
	}
	seated, _, ok := oh.StageOf(s.SpaceID, req.TargetUserID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the Space's seats", true)
		return
	}
	if !seated {
		oh.AckError("NOT_FOUND", "that person is not in this Space", false)
		return
	}

	at := oh.NowIso()
	flag := 0
	if muted {
		flag = 1
	}
	op, guard := writeOf(req.Kind, s, req.TargetUserID, muted, at, caller)
	applied, err := oh.SpaceCommit(s.ConversationID,
		[]oh.DBOp{op},
		guard,
		[]interface{}{s.SpaceID, req.TargetUserID, at, flag},
		d.eventType,
		map[string]interface{}{
			"space_id":        s.SpaceID,
			"conversation_id": s.ConversationID,
			"target_user_id":  req.TargetUserID,
			"muted":           muted,
			// Orders a decision a device hears twice — here and in a join
			// answer's list — by when it was made, not by arrival.
			"changed_at": at,
			"by_user_id": caller,
		})
	if err != nil {
		oh.AckDBError("space-mute: commit failed", err)
		return
	}
	if !applied {
		now2, ok := d.read(s.SpaceID, req.TargetUserID)
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not tell why the mute did not land", true)
			return
		}
		if now2 == muted {
			heard(d, s, req.Kind, req.TargetUserID, muted, true)
			return
		}
		oh.AckError("RATE_LIMITED", "that person's mute changed a moment ago", true)
		return
	}
	heard(d, s, req.Kind, req.TargetUserID, muted, false)
}

// heard sets the SFU to the decision on record and answers. A decision the SFU
// did not take is said, retryable: the retry finds it on record and tells the
// SFU again.
func heard(d decision, s oh.Space, kind, target string, muted, deduped bool) {
	if err := d.sync(s, target); err != nil {
		oh.LogError("space-mute: " + err.Error())
		oh.AckError("SERVICE_UNAVAILABLE", "the call room did not take the mute yet", true)
		return
	}
	out := map[string]interface{}{"space_id": s.SpaceID, "user_id": target, "kind": kind, "muted": muted}
	if deduped {
		out["deduped"] = true
	}
	oh.AckOk(out)
}
