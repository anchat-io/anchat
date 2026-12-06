// space-end — handler for the `space.end` op.
//
// Ends a live Space for everyone: its host, or an OWNER/ADMIN of the group —
// either way still a member of it.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	SpaceID string `json:"space_id"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.SpaceID == "" {
		oh.AckError("VALIDATION_FAILED", "space_id required", false)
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
		oh.AckError("AUTH_FORBIDDEN", "only the host or a group admin ends a Space", false)
		return
	}
	// Past its limit already: it ended there, TIME_LIMIT — not now, by the caller.
	if ended, err := oh.EndIfPastLimit(s); err != nil {
		oh.AckDBError("space-end: time-limit end failed", err)
		return
	} else if ended {
		oh.AckOk(map[string]interface{}{"space_id": s.SpaceID, "ended": true, "deduped": true})
		return
	}
	reason := "ADMIN"
	if caller == s.HostUserID {
		reason = "HOST"
	}
	applied, err := oh.EndSpace(s, reason, oh.NowIso())
	if err != nil {
		oh.AckDBError("space-end: commit failed", err)
		return
	}
	oh.AckOk(map[string]interface{}{"space_id": s.SpaceID, "ended": true, "deduped": !applied})
}
