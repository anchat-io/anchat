// join-request-create — handler for `join-request.create`.
// Self-request to join a public group: writes a PENDING participant row with
// requested_by = caller. Group admins see it in their pending-invitations
// inbox and approve/reject.
//
// One commit: the request, its
// event on the group's ADMINS' topic, the push trigger, and the write's record.
// A request sent again is answered from its record — never made PENDING again
// over an answer an admin gave in between. A request made again while the
// caller's own request is still open changes nothing: no seq, no event, no
// push; it is answered done with `already_pending`. A request is a request of
// its own only after the one before it closed (withdrawn, declined, left).
//
// A REQUEST IS ADMINS-ONLY DATA: its event never rides the
// conversation's topic, which every member syncs — a member stored it, and
// showed it once promoted, long after the owner had closed it. The admins'
// topic (group/<id>/admins) is read by the group's current owner and admins
// alone, and replayed by one promoted later. The commit still allocates the
// conversation's seq: the row's version is on that axis, where its approval
// and its close compare with it.
//
// THE ANSWER NAMES THE ADMINS. A requester
// shows itself to the people it asks: its device seals a profile grant to the
// group's admins (`card` for a public group). It cannot read the group's
// members before it is let in, so the answer carries the one list it needs —
// `admin_user_ids`, the group's current OWNER and ADMIN accounts (left_at NULL,
// ordered, at most 50) — and `KeyAccess` lets the requester fetch the keys of
// exactly those accounts while its request is pending (keyaccess.go). The list is
// part of the recorded answer, so a replay returns the one the first answer gave.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	UserID         string `json:"user_id"`
	ParticipantID  string `json:"participant_id"`
	RequestedAt    string `json:"requested_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.UserID == "" || req.ParticipantID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id, user_id, participant_id required", false)
		return
	}
	if req.RequestedAt == "" {
		oh.AckError("VALIDATION_FAILED", "requested_at required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.UserID {
		oh.AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return
	}

	// The key is PER-ATTEMPT (participant_id + requested_at): a re-request
	// after a cancel or a decline reuses the participant_id with a fresh
	// requested_at, and is a request of its own. It names the group too: without it a request resent naming another group was
	// answered as this one.
	//
	// Right after auth, before the group and tier gates: a request
	// this caller made and sends again is answered as done — never refused
	// because the group closed or changed its tiers since.
	w, done := oh.BeginWrite("join-request.create", caller,
		oh.RequestKey(req.ParticipantID, req.RequestedAt, req.ConversationID), req)
	if done {
		return
	}
	// Every request is charged to the requester's budget: a
	// request sent again with a fresh requested_at pushed every admin each time,
	// without limit. After the record, so a send answered from it costs nothing.
	if !oh.AckJoinRequestBudgetSpent(caller) {
		return
	}

	// Verify the group is public + enforce the tier allowlist (server-authoritative
	// mirror of client canJoinByTiers). join_allowed_tiers is a CSV set: ""=OPEN,
	// "PREMIUM"=Premium-only, "VIP"=VIP-only (literal whitelist, NOT hierarchical).
	//
	// A live GROUP alone takes requests: `is_public` is a column of
	// every conversation, so a direct chat, a room or a deleted group marked
	// public took a request — a stranger's PENDING row in a conversation that
	// has no admins to answer it. Held in the guard too (openForRequests).
	var rows []struct {
		IsPublic         int    `json:"is_public"`
		JoinAllowedTiers string `json:"join_allowed_tiers"`
		Open             int    `json:"open"`
	}
	if !oh.DBQueryInto(
		`SELECT COALESCE(is_public, 0) AS is_public,
		        COALESCE(join_allowed_tiers, '') AS join_allowed_tiers,
		        (conversation_type = 'GROUP' AND status = 'ACTIVE') AS open
		 FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{req.ConversationID}, &rows,
	) || len(rows) == 0 {
		oh.AckError("NOT_FOUND", "conversation not found", false)
		return
	}
	if rows[0].IsPublic != 1 || rows[0].Open != 1 {
		oh.AckError("AUTH_FORBIDDEN", "this group is not accepting join requests", false)
		return
	}
	tier, err := oh.ResolveTier(req.UserID)
	if err != nil {
		oh.AckTierReadFailed(err)
		return
	}
	if !oh.CanJoinByTiers(rows[0].JoinAllowedTiers, tier) {
		oh.AckError("TIER_GATE", "this group doesn't accept join requests from your tier", false)
		return
	}

	// A BANNED PERSON CANNOT ASK (which moved here what an earlier
	// check read off the admins' personal blocks): the group's ban list is
	// the group's own fact, kept apart from anyone's block. Read before the
	// commit, like the tier gate, and asked again in its guard: a request this
	// caller made before the ban is answered at its record above, and an admin
	// declines or approves a request already pending.
	if banned, ok := oh.BannedFromGroup(req.ConversationID, req.UserID); !ok {
		return
	} else if banned {
		// The cause is for the log, never for the requester.
		oh.LogInfo("join-request.create refused: the requester is banned from the group")
		oh.AckJoinRequestNotAccepted()
		return
	}

	// The admins the requester may show itself to. Read once, before the commit;
	// the answer (and the record that replays it) carries them.
	adminIDs, ok := oh.JoinRequestAdmins(req.ConversationID)
	if !ok {
		return
	}

	// A CURRENT MEMBER'S REQUEST CHANGES NOTHING: the guard, read once into the
	// record before anything changes. The upsert used to keep an active ACCEPTED
	// member ACCEPTED but bump their row's seq and announce a join request
	// anyway — to every admin, and as a push. Refused, the request writes its
	// record and nothing else, and is answered done with `already_member`, so
	// "the request is waiting" and "you are in" are told apart.
	//
	// AN OPEN REQUEST ASKED AGAIN CHANGES NOTHING: the caller's own request
	// still PENDING and not left is not stamped again, announced again or pushed
	// again — every tap of an older client's Request button over its own open
	// request rang every admin. It writes its record and nothing else, answered
	// done with `already_pending`, still naming the admins (the requester's
	// device grants them its card on that answer).
	//
	// Every other row is a request now: a fresh one, a request made again after
	// the one before it closed (withdrawn or declined), a former member's
	// (left_at set — re-approval needed, and any ADMIN/OWNER role they held is
	// gone), an invitation the user answers by asking instead.
	home := "conversation/" + req.ConversationID
	applied := w.Applied()
	pid := requestRowID(req.ConversationID, req.UserID)
	ids := map[string]string{
		"conversation_id": req.ConversationID,
		"user_id":         req.UserID,
		"participant_id":  pid,
		// requested_at is the PER-ATTEMPT identity. The push handler keys its
		// claim on (participant_id, requested_at), so a re-request after a
		// cancel or a decline — which REUSES the participant_id — still pushes
		// the admins.
		"requested_at": req.RequestedAt,
	}
	// The requester's row as the commit wrote it. NO PROFILE BUNDLE: a join requester holds nothing and the admins hold nothing of
	// theirs until the admin accepts; then profiles come as grants.
	const theRow = `FROM conversation_participants p WHERE p.conversation_id = ? AND p.user_id = ?`
	row := []interface{}{req.ConversationID, req.UserID}

	// The group's admins' topic: the in-app path, for every owner and admin.
	owe := w.OweJoinRequestEvent(home, "join-request.created", ids, theRow, row)
	// The push trigger, for an idle admin: join-request-push-handler, on the
	// global `requests:join`, reads the wake's type, ids and `seq` — published
	// once, as the wake it was. The seq is the conversation's, allocated by this
	// commit: a server fact, fresh for every request, and what the handler keys
	// its one push per admin on — never `requested_at`, the
	// client's.
	owe = append(owe, w.OwePushTrigger(home, "requests:join", "join-request.created", ids)...)

	notBanned := oh.NotBanned(req.ConversationID, req.UserID)
	open := openOwnRequest(req.ConversationID, req.UserID)
	pending, _ := json.Marshal(oh.Done(map[string]interface{}{
		"request_id": pid, "already_pending": true, "admin_user_ids": adminIDs}))
	member, _ := json.Marshal(oh.Done(map[string]interface{}{
		"request_id": pid, "already_member": true, "admin_user_ids": adminIDs}))
	// MUTATION: the two answers swapped — a member is told its request waits.
	standing := oh.RefusedFrom(`CASE WHEN `+open.SQL+` THEN ? ELSE ? END`,
		append(append([]interface{}{}, open.Args...), string(pending), string(member))...)
	w.Commit(oh.Write{
		Home: home,
		// Not a current member, and not banned as the commit starts: a ban that
		// landed after the early read refuses the request here, in the same
		// neutral words (oh.JoinRequestRefusal). And the group still open to
		// requests: public, a live GROUP.
		Guard: oh.AndCond(openForRequests(req.ConversationID), oh.Cond{SQL: `NOT EXISTS (SELECT 1 FROM conversation_participants
		                 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
		                   AND COALESCE(acceptance_status, 'ACCEPTED') = 'ACCEPTED')
		                 AND NOT ` + open.SQL + `
		                 AND ` + notBanned.SQL,
			// MUTATION: the open-request term dropped — an open request is stamped
			// again, announced to every admin and pushed.
			Args: append(append([]interface{}{req.ConversationID, req.UserID}, open.Args...),
				notBanned.Args...)}),
		// The request and the seq it is announced at commit together: the row
		// records the conversation seq this commit allocated.
		//
		// Keyed on (conversation_id, user_id), the participant's identity: a row
		// of the caller's in this group is the one asked again. A participant_id
		// another row holds fails the commit, answered CONFLICT `taken` — which,
		// with the id derived (requestRowID), only a row written before it can do.
		Change: []oh.DBOp{oh.Exec(
			`INSERT INTO conversation_participants
			   (participant_id, conversation_id, user_id, role,
			    acceptance_status, joined_at, requested_by, server_seq)
			 SELECT ?, ?, ?, 'MEMBER', 'PENDING', ?, ?, `+oh.RowSeqSQL()+`
			 WHERE `+applied.SQL+`
			 ON CONFLICT(conversation_id, user_id) DO UPDATE SET
			   server_seq = excluded.server_seq,
			   -- A row leaving ACCEPTED remembers it was a member (migration 0106):
			   -- a former member's keys stay fetchable to the group.
			   `+oh.EverMemberKeptSQL+`,
			   acceptance_status = 'PENDING',
			   -- A returning member does not keep a prior ADMIN role; a
			   -- group's owner, by created_by, is still its owner (RoleOnReturnSQL).
			   role = `+oh.RoleOnReturnSQL+`,
			   requested_by = excluded.requested_by,
			   -- A self-request is NEVER an invitation: invite and request
			   -- provenance stay mutually exclusive, or the row shows as an
			   -- "invitation" in the requester's pendingGroupRequests.
			   invited_by = NULL,
			   left_at = NULL`,
			append([]interface{}{pid, req.ConversationID, req.UserID,
				req.RequestedAt, req.UserID, home}, applied.Args...)...,
		)},
		Owe: owe,
	}, oh.Done(map[string]interface{}{"request_id": pid, "admin_user_ids": adminIDs}),
		oh.RefusalUnless(openForRequests(req.ConversationID), "AUTH_FORBIDDEN", reasonNotAcceptingRequests,
			oh.JoinRequestRefusal(req.ConversationID, req.UserID, standing)))
}

// openOwnRequest holds when the caller's row in the group is an open request of
// its own: PENDING, asked by the caller, not left. A withdrawn request (left),
// a declined one, a former member's row and an invitation (asked by no one) do
// not match: asking after any of them is a request of its own.
func openOwnRequest(conversationID, userID string) oh.Cond {
	return oh.Cond{SQL: `EXISTS (SELECT 1 FROM conversation_participants
	                 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
	                   AND acceptance_status = 'PENDING'
	                   AND COALESCE(requested_by, '') = user_id)`,
		Args: []interface{}{conversationID, userID}}
}

// requestRowID is the id a new request row is written under: the one every
// admission derives for (conversation, user) — participant-add, MirrorIntoRooms,
// conversation-create-group, room-create. It used to be the client's
// `participant_id`, inserted as the primary key: a request to ANY open group
// naming "<G>:<victim>" took the id a later invitation or approval of the victim
// into G needs, and every one of those failed `taken` for good.
// The client's value is now only part of the attempt's record key.
func requestRowID(conversationID, userID string) string {
	return conversationID + ":" + userID
}

// openForRequests holds when the conversation is a live, public GROUP.
func openForRequests(conversationID string) oh.Cond {
	return oh.Cond{SQL: `EXISTS (SELECT 1 FROM conversations
	                 WHERE conversation_id = ? AND conversation_type = 'GROUP' AND status = 'ACTIVE'
	                   AND COALESCE(is_public, 0) = 1)`, Args: []interface{}{conversationID}}
}

// reasonNotAcceptingRequests: the group closed to requests (made private,
// deleted) between the read and the commit — refused for good.
const reasonNotAcceptingRequests = "not_accepting_requests"
