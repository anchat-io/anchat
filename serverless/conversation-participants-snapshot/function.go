// conversation-participants-snapshot — handler for `conversation.participants-snapshot`.
// READ side (outbox terminal-failure compensation).
//
// Returns the AUTHORITATIVE full participant set for ONE conversation: every
// row (active AND left) with the fields the client needs to converge its local
// conversation_participants to server truth. The caller must be an active
// participant of the conversation. Other people's join requests (open, withdrawn
// or declined) only to an accepted owner or admin: a request is
// admins-only data, so the set a member is served is the set a member may hold —
// and an admin's states the group's open requests, which a device promoted to
// admin reads here (reconcileGroupJoinRequests) for what the admins' topic's replay
// no longer holds.
//
// Why this exists: an optimistic local mutation (participant.remove / .promote /
// .demote, join-request.approve→add, message-request.accept, transfer-owner)
// writes local state BEFORE the server acks. If that outbox op then dies
// permanently (business rejection or retry exhaustion), the local row diverges
// from the server with nothing to reconcile it — e.g. a target shows locally
// "removed" while the server still has them active. The client's compensation
// handler pulls THIS snapshot and overwrites the conversation's local
// participant rows authoritatively (the op is dead, so server truth is
// definitionally correct). Distinct from conversation.membership-snapshot, which
// returns only the CALLER's own membership set (one column, all conversations);
// this returns ALL participants of ONE conversation, with their roles/state.
//
// Read at consistency "" (weak / leader-routed), NOT "none". This drives a
// client-side authoritative overwrite of the local participant list, so it must
// never omit or misreport a participant off a lagging follower (that would evict
// a legitimate member locally). It is invoked only on a rare terminal outbox
// failure, so the leader read cost is irrelevant. Same leader-read rationale as
// sync-deltas: a delivery/correctness-critical gather reads the leader.
package main

import oh "anchat/serverless/oramahost"

type request struct {
	ConversationID string `json:"conversation_id"`
}

type participant struct {
	ParticipantID    string  `json:"participant_id"`
	UserID           string  `json:"user_id"`
	Role             string  `json:"role"`
	AcceptanceStatus string  `json:"acceptance_status"`
	JoinedAt         string  `json:"joined_at"`
	LeftAt           *string `json:"left_at"`
	InvitedBy        *string `json:"invited_by"`
	RequestedBy      *string `json:"requested_by"`
	// Whether the member lifted Ghost Trail for this conversation:
	// the row is overwritten verbatim, so it owes what the live apply of the
	// row owes — a stale flag left standing hides or shows a member for good.
	GhostTrailExempt int    `json:"ghost_trail_exempt"`
	ServerSeq        *int64 `json:"server_seq"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if req.ConversationID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id is required", false)
		return
	}

	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	// Only an active member of the conversation may read its participant set.
	// Not a participant, by name: a device that still holds
	// this conversation as its own reads the reason and converges, never the
	// words. A membership that could not be read is not "not a member".
	member, readable := oh.ParticipationOf(req.ConversationID, caller)
	if !readable {
		oh.AckError("STORAGE_ERROR", "participant lookup failed", true)
		return
	}
	if !member {
		oh.AckErrorWithDetails("AUTH_FORBIDDEN", "not a participant of this conversation", false,
			map[string]interface{}{"reason": oh.ReasonNotAParticipant})
		return
	}

	var rows []struct {
		ParticipantID    string  `json:"participant_id"`
		UserID           string  `json:"user_id"`
		Role             string  `json:"role"`
		AcceptanceStatus string  `json:"acceptance_status"`
		JoinedAt         string  `json:"joined_at"`
		LeftAt           *string `json:"left_at"`
		InvitedBy        *string `json:"invited_by"`
		RequestedBy      *string `json:"requested_by"`
		GhostTrailExempt int     `json:"ghost_trail_exempt"`
		ServerSeq        *int64  `json:"server_seq"`
	}
	// The owner too: ownership is held in conversations.created_by,
	// and a reconcile that restores the participants but not the owner leaves a
	// refused transfer half undone — the owner reading as a member, and leaving
	// as one.
	// With the conversation topic's seq as the read found it: the owner's
	// version on the axis a hand-over stamps, so a device never puts back an
	// owner a hand-over it applied since has moved.
	var owner []struct {
		CreatedBy string `json:"created_by"`
		OwnerSeq  int64  `json:"owner_seq"`
	}
	if err := oh.DBQueryBatchIntoConsistency(
		[]oh.DBOp{
			// The owner and the topic's seq FIRST: the participants read after it in
			// the same batch reflect at least every membership event at or below that
			// seq, so a device may hold the list as whole at it (members_stated_seq).
			oh.Query(`SELECT c.created_by,
			                 COALESCE((SELECT next_seq FROM event_seq WHERE topic = 'conversation/' || c.conversation_id), 0) AS owner_seq
			          FROM conversations c WHERE c.conversation_id = ?`, req.ConversationID),
			// Another person's join request only to an accepted owner or admin of
			// the group (a pending request is admins-only data, as a ban
			// is) — decided in the read, on the state it reads. The caller's own
			// row is theirs.
			oh.Query(
				`SELECT p.participant_id, p.user_id, p.role, p.acceptance_status, p.joined_at,
				        p.left_at, p.invited_by, p.requested_by, p.ghost_trail_exempt, p.server_seq
				 FROM conversation_participants p
				 WHERE p.conversation_id = ?
				   AND (`+oh.NotOthersJoinRequestSQL("p")+`
				        OR EXISTS (SELECT 1 FROM conversation_participants me
				                   WHERE me.conversation_id = p.conversation_id AND me.user_id = ?
				                     AND me.left_at IS NULL AND me.role IN ('OWNER', 'ADMIN')
				                     AND `+oh.AcceptedMemberAsMeSQL+`))`,
				req.ConversationID, caller, caller),
		},
		[]interface{}{&owner, &rows},
		"",
	); err != nil {
		oh.AckDBError("participants snapshot read failed", err)
		return
	}

	participants := make([]participant, 0, len(rows))
	for _, r := range rows {
		if r.UserID == "" {
			continue
		}
		participants = append(participants, participant{
			ParticipantID:    r.ParticipantID,
			UserID:           r.UserID,
			Role:             r.Role,
			AcceptanceStatus: r.AcceptanceStatus,
			JoinedAt:         r.JoinedAt,
			LeftAt:           r.LeftAt,
			InvitedBy:        r.InvitedBy,
			RequestedBy:      r.RequestedBy,
			GhostTrailExempt: r.GhostTrailExempt,
			ServerSeq:        r.ServerSeq,
		})
	}

	// A conversation always has a creator; one the read did not find is said as
	// absent (null), never as an empty owner the client would write.
	var createdBy, ownerSeq interface{}
	if len(owner) == 1 && owner[0].CreatedBy != "" {
		createdBy, ownerSeq = owner[0].CreatedBy, owner[0].OwnerSeq
	}
	oh.AckOk(map[string]interface{}{
		"conversation_id": req.ConversationID,
		"participants":    participants,
		"created_by":      createdBy,
		"owner_seq":       ownerSeq,
	})
}
