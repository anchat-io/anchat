// space-start — handler for the `space.start` op.
//
// Opens a live Space in a group. Only the group's OWNER or an ADMIN starts
// one, and only on a paid tier: the host's tier sets the Space's limits
// (PREMIUM: 4 seats including the host, 60 minutes; VIP: 100 seats, no time
// limit). At most one Space is live per group — a second start names the live
// one and its host, and the partial unique index on `spaces` settles two starts
// that race.
//
// `space_id` is the client's — a UUID, since it is also the SFU room id and
// the call-history id — and a retry with it answers the same Space.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	SpaceID        string `json:"space_id"`
	ConversationID string `json:"conversation_id"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if !oh.IsUUID(req.SpaceID) || req.ConversationID == "" {
		oh.AckError("VALIDATION_FAILED", "space_id (a UUID) and conversation_id required", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	role, ok := oh.GroupRole(req.ConversationID, caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read group membership", true)
		return
	}
	if !oh.IsGroupAdmin(role) {
		oh.AckError("AUTH_FORBIDDEN", "only the group's owner or an admin starts a Space", false)
		return
	}
	tier, ok := oh.ResolveTierStrict(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the host's tier", true)
		return
	}
	if !oh.CanHostSpace(tier) {
		oh.AckError("TIER_GATE", "hosting a Space needs Premium or VIP", false)
		return
	}

	existing, found, ok := oh.LoadSpace(req.SpaceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the Space", true)
		return
	}
	if found {
		if existing.ConversationID == req.ConversationID && existing.HostUserID == caller {
			// A retry: the first attempt's push wake may not have gone out. The
			// broadcaster pushes each member once per Space, so waking it again
			// costs nothing.
			announcePush(existing)
			oh.AckOk(map[string]interface{}{"space": oh.SpaceRow(existing), "deduped": true})
			return
		}
		oh.AckError("CONFLICT", "space_id is taken", false)
		return
	}
	if answeredLive(req, caller) {
		return
	}

	maxParticipants, minutes := oh.SpaceLimits(tier)
	s := oh.Space{
		SpaceID:         req.SpaceID,
		ConversationID:  req.ConversationID,
		HostUserID:      caller,
		HostTier:        tier,
		MaxParticipants: maxParticipants,
		StartedAt:       oh.NowIso(),
	}
	if minutes > 0 {
		endsAt, ok := oh.PlusMinutes(s.StartedAt, minutes)
		if !ok {
			oh.AckError("SERVER_ERROR", "could not compute the Space's end", false)
			return
		}
		s.EndsAt = endsAt
	}
	row := oh.SpaceRow(s)

	ops := []oh.DBOp{
		oh.Exec(
			`INSERT INTO spaces
			    (space_id, conversation_id, host_user_id, host_tier,
			     max_participants, started_at, ends_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			s.SpaceID, s.ConversationID, s.HostUserID, s.HostTier,
			row["max_participants"], s.StartedAt, row["ends_at"],
		),
		// No call-history row: a device that hosts or joins the
		// Space writes its own, locally.
	}
	applied, err := oh.SpaceCommit(s.ConversationID, ops,
		`EXISTS (SELECT 1 FROM spaces WHERE space_id = ? AND started_at = ?)`,
		[]interface{}{s.SpaceID, s.StartedAt},
		"space.started", row)
	if err != nil {
		// Two starts raced: the other's row is live — or it is this very start,
		// sent twice and landing once.
		if answeredLive(req, caller) {
			return
		}
		oh.AckDBError("space-start: commit failed", err)
		return
	}
	if !applied {
		oh.AckError("STORAGE_ERROR", "the Space did not land", true)
		return
	}
	announcePush(s)
	oh.AckOk(map[string]interface{}{"space": row})
}

// announcePush wakes space-push-broadcaster (subscribed to spaces:push), which
// pushes every member "<host> started a Space". It reads the Space back by id
// and trusts nothing else in the wake. A wake that does not go out costs the
// push, not the Space — said in the log, and the start still answers.
func announcePush(s oh.Space) {
	const topic = "spaces:push"
	seq := oh.NextSeq(topic)
	if seq == 0 {
		oh.LogError("space-start: no seq for the push wake, space=" + s.SpaceID)
		return
	}
	if !oh.PubSubPublish(topic, oh.WrapWake(topic, oh.WakeUp{
		Topic:           topic,
		Seq:             seq,
		Type:            "space.started",
		IDs:             map[string]string{"space_id": s.SpaceID, "conversation_id": s.ConversationID},
		ServerTimestamp: oh.NowMillis(),
	})) {
		oh.LogError("space-start: push wake not published, space=" + s.SpaceID)
	}
}

// answeredLive answers when the group already has a live Space: this start's
// own (a retry that overlapped the first send) or another one.
func answeredLive(req request, caller string) bool {
	live, found, ok := oh.LiveSpaceOf(req.ConversationID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the group's Space", true)
		return true
	}
	if !found {
		return false
	}
	// Past its limit, not yet ended by space-reap: end it there and go on.
	if ended, err := oh.EndIfPastLimit(live); err != nil {
		oh.AckDBError("space-start: ending the expired Space failed", err)
		return true
	} else if ended {
		return false
	}
	if live.SpaceID == req.SpaceID && live.HostUserID == caller {
		announcePush(live) // as for a retry above
		oh.AckOk(map[string]interface{}{"space": oh.SpaceRow(live), "deduped": true})
		return true
	}
	// It names the live Space and its host: a host who starts again
	// while their own Space is live — the first start landed and its answer was
	// lost — joins that Space instead of being refused. The caller is a group
	// admin (checked above), who sees the host anyway.
	oh.AckErrorWithDetails("SPACE_LIVE", "this group already has a live Space", false,
		map[string]interface{}{"space_id": live.SpaceID, "host_user_id": live.HostUserID})
	return true
}
