// join-request-approve — handler for `join-request.approve`.
// Admin/owner approves a join request: PENDING → ACCEPTED.
//
// One commit: the approval, its
// signed group state link, the member in every room of
// the group, the events, every copy the approval owes — the requester's own
// inboxes, the conversation as it stands, the members' feeds, the request's
// close on the group's ADMINS' topic, the chain's announcement —
// and the write's record. An approval sent again is answered from its record:
// it never approves a LATER request by the same person, removed since and
// asking again, which no admin has seen.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID  string `json:"conversation_id"`
	ParticipantID   string `json:"participant_id"`
	RequesterUserID string `json:"requester_user_id"`
	Nonce           string `json:"nonce"`
	ApprovedAt      string `json:"approved_at"`
	// The admission, signed onto the group's chain by the admin approving it.
	// Absent only for a group with no chain yet.
	GroupStateLink *oh.GroupStateLink `json:"group_state_link,omitempty"`
}

// digested is the request as its digest tells it apart: without its group
// state link, which the outbox signs as it sends and may sign again, or leave
// off, between two sends of the same request (departureSigning,
// admissionSigning). The link is what the commit claims, never what the
// request is.
func (r request) digested() request {
	r.GroupStateLink = nil
	return r
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.ParticipantID == "" || req.RequesterUserID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id, participant_id, requester_user_id required", false)
		return
	}
	if req.ApprovedAt == "" {
		oh.AckError("VALIDATION_FAILED", "approved_at required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Right after auth, before the admin gate: an approval this caller
	// made and sends again is answered as done — never refused because they are
	// no admin any more.
	//
	// The key names every field the approval acts on beside its nonce: the group, the requester and the time — never the
	// link, which the outbox signs as it sends and signs again after a lost
	// position. A lost position leaves no record (refused before the commit,
	// or failing it whole), so the approval sent with its new link runs; one
	// that committed is answered from its record whatever link the next send
	// carries.
	key := oh.RequestKey(req.ParticipantID, "approve", req.Nonce,
		req.ConversationID, req.RequesterUserID, req.ApprovedAt)
	w, done := oh.BeginWrite("join-request.approve", caller, key, req.digested())
	if done {
		return
	}
	if !oh.IsAdmin(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "only OWNER or ADMIN can approve", false)
		return
	}
	// The member cap follows the group CREATOR's plan (participant-add's rule):
	// an approval takes a seat, so it is held to the cap like an admission — it was not checked at all. Resolved here; the count is
	// the commit's (SeatsOf below: the plan's cap and the group's ceiling).
	var owner []struct {
		CreatedBy string `json:"created_by"`
	}
	if err := oh.DBQueryV2(`SELECT created_by FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{req.ConversationID}, &owner); err != nil {
		oh.AckDBError("join-request-approve: could not read the group's owner", err)
		return
	}
	if len(owner) == 0 {
		oh.AckError("NOT_FOUND", "conversation not found", false)
		return
	}
	creatorTier, err := oh.ResolveTier(owner[0].CreatedBy)
	if err != nil {
		oh.AckTierReadFailed(err)
		return
	}

	link, proceed := oh.CheckAdmissionLink(req.ConversationID, caller, req.GroupStateLink, []string{req.RequesterUserID})
	if !proceed {
		return
	}
	if link.Ours {
		// The caller's link holds its position, and this approval had no record
		// when it began: a send of it that overlapped this one committed in
		// between — answered from its record — or another change of the
		// caller's holds the position, which this approval does not.
		if _, done := oh.BeginWrite("join-request.approve", caller, key, req.digested()); done {
			return
		}
		oh.AckLinkPositionTaken()
		return
	}

	// ONLY A CURRENT, PENDING JOIN REQUEST IS APPROVED: the guard, read once
	// into the record before anything changes. A request already approved,
	// declined or withdrawn (left_at set) is refused CONFLICT `not_pending` on
	// every run, with nothing written — its link neither. Kept apart from a lost
	// position (oramahost.LinkPositionTaken): this one the client must not sign
	// again.
	//
	// A join request, never an invitation (requested_by = the requester): an
	// invitation is the invitee's to accept (message-request.accept), and an
	// admin "approving" one put a person into a group they never agreed to join.
	// A withdrawn request that was approved anyway stood ACCEPTED and left —
	// and was mirrored into the group's rooms.
	home := "conversation/" + req.ConversationID
	applied := w.Applied()

	// Key on (conversation_id, user_id) — the canonical participant identity —
	// NOT participant_id, a surrogate that diverges across devices (a client
	// optimistic insert generates a random one, participant-add `conv:uid`), so
	// keying on it matched 0 rows ("Accept did nothing").
	//
	// Both provenance columns are cleared: the member must never match the
	// invitee's pendingGroupRequests (invited_by IS NOT NULL) nor the owner's
	// incomingJoinRequests (requested_by = user_id).
	//
	// join_seq: where this member's view of the conversation begins — their own
	// approval event and everything after it (protocol, history for members
	// who join later). The approval's seq is allocated first in this commit, so the floor is the seq before it; the row records the
	// approval's own.
	change := []oh.DBOp{}
	claimAt := -1
	// THE LINK ADDS ONLY WHOM THIS COMMIT ADMITS (oh.LinkAddsOnlyAdmitted):
	// the one row it writes is the requester's pending request, so the link adds
	// nobody who is a current, accepted member. In the guard and in the claim.
	// A request no longer pending is named first (not_pending, which the client
	// does not sign again); the link's refusal only where the request stands.
	linkAdmits := oh.Cond{SQL: `1`}
	notPending := oh.Refused("CONFLICT", "not_pending")
	linkRefusal := notPending
	if link.Claim {
		linkAdmits = oh.LinkAddsOnlyAdmitted(link.AddedJSON(), req.ConversationID)
		linkRefusal = oh.RefusalUnless(linkAdmits, "CONFLICT", oh.LinkAddsCurrentMember, notPending)
	}
	if link.Claim {
		// The link is claimed only where the approval applies — an approval
		// refused must not leave its link behind — and before the member, so a
		// position another link took since it was read fails the commit whole
		// (Taken below).
		claimAt = len(change)
		change = append(change, oh.InsertGroupStateLinkWhereOp(req.ConversationID, caller, *link.Link,
			applied.SQL+" AND "+linkAdmits.SQL, append(append([]interface{}{}, applied.Args...), linkAdmits.Args...)...))
	}
	change = append(change, oh.Exec(
		`UPDATE conversation_participants
		 SET acceptance_status = 'ACCEPTED', joined_at = ?,
		     invited_by = NULL, requested_by = NULL,
		     join_seq = MAX(COALESCE(`+oh.RowSeqSQL()+`, 1) - 1, 0),
		     server_seq = `+oh.RowSeqSQL()+`
		 WHERE conversation_id = ? AND user_id = ? AND `+applied.SQL,
		append([]interface{}{req.ApprovedAt, home, home, req.ConversationID, req.RequesterUserID}, applied.Args...)...,
	))
	// The member in every room of the group, in this commit (rooms.go): room set
	// == the group's ACCEPTED set. Its join floor is written by the statement
	// that creates the row.
	rooms := oh.MirrorIntoRooms(w, req.ConversationID, req.RequesterUserID, req.ApprovedAt)
	change = append(change, rooms.Change...)

	ids := map[string]string{
		"conversation_id": req.ConversationID,
		"user_id":         req.RequesterUserID,
		"participant_id":  req.ParticipantID,
	}
	// The new member's row as the commit wrote it, to the members and to the
	// member themselves. NO PROFILE BUNDLES: a
	// profile is a key granted over the pairwise channel and a blob pulled,
	// never plaintext in an event.
	approved := oh.ParticipantJSON("p")
	approvedSelf := approved
	const theRow = `FROM conversation_participants p WHERE p.conversation_id = ? AND p.user_id = ?`
	row := []interface{}{req.ConversationID, req.RequesterUserID}

	// The requester's own feed and request inbox.
	owe := w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "join-request.approved-self", IDs: ids,
		Stamp: oh.StampServerSeq}, oh.RowData{
		Topic: `'user/' || p.user_id || '/feed'`, JSON: approvedSelf, From: theRow, Args: row,
	})
	owe = append(owe, w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "join-request.approved-self", IDs: ids,
		Stamp: oh.StampServerSeq}, oh.RowData{
		Topic: `'user/' || p.user_id || '/requests'`, JSON: approvedSelf, From: theRow, Args: row,
	})...)
	// And the conversation as it stands, to the new member's feed: their floor
	// starts here, so every setting changed before it — and everyone who joined
	// before them — reaches them only this way. Stamped with the
	// approval's seq, so it supersedes the invite-time state and loses to
	// anything newer.
	owe = append(owe, w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "conversation.updated",
		IDs: map[string]string{"conversation_id": req.ConversationID}, Stamp: oh.StampServerSeq,
		Part: "snapshot"}, oh.RowData{
		Topic: `'user/' || p.user_id || '/feed'`, JSON: oh.ConversationSnapshotJSON("c"),
		From: `FROM conversation_participants p JOIN conversations c ON c.conversation_id = p.conversation_id
		       WHERE p.conversation_id = ? AND p.user_id = ?`,
		Args: row,
	})...)
	// The request's close on the group's ADMINS' topic, where every
	// owner and admin reads the requests — the ones of this moment and any
	// promoted later, who replays it. The membership itself is the group
	// topic's event (members must learn the new member).
	owe = append(owe, w.OweJoinRequestEvent(home, "join-request.approved", ids, theRow, row)...)
	if link.Claim {
		// The chain moved with the approval: every member pulls it — the new
		// one among them — so the next send by anyone mints under the head that
		// names the newcomer.
		owe = append(owe, w.OweGroupStateChange(home, req.ConversationID, link.Link.Seq)...)
	}
	owe = append(owe, rooms.Owe...)

	// The request still pending, the approver still an admin and a seat free,
	// all read as the commit starts: an admin demoted since
	// the read above approves nobody, and approvals racing for a Free group's
	// last seat do not both land. Each refusal by its own name.
	pending := oh.Cond{SQL: `EXISTS (SELECT 1 FROM conversation_participants
		                 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
		                   AND acceptance_status = 'PENDING' AND requested_by = user_id)`,
		Args: []interface{}{req.ConversationID, req.RequesterUserID}}
	seat := oh.SeatsOf(req.ConversationID, creatorTier, oh.OneSeat())
	// The answer names the link it committed, in the record too:
	// the client keeps its own link as its chain's head only when this names it.
	var answer map[string]interface{}
	if link.Claim {
		answer = map[string]interface{}{"group_state_link": link.Link.HeldAnswer()}
	}
	w.Commit(oh.Write{
		Home:   home,
		Guard:  oh.AndCond(oh.AndCond(oh.AndCond(oh.AdminStands(req.ConversationID, caller), seat.Cond()), pending), linkAdmits),
		Marks:  rooms.Marks,
		Change: change,
		Event:  w.EventFrom(home, "join-request.approved", approved, theRow, row, ids, oh.StampServerSeq),
		Owe:    owe,
		// A position another link took between the read above and this commit:
		// nothing was applied, and the client signs again on the head that won.
		Taken: func(i int) bool {
			if i != claimAt {
				return false
			}
			oh.AckLinkPositionTaken()
			return true
		},
	}, oh.Done(answer), oh.AdminRefusal(req.ConversationID, caller, seat.RefusalUnless(
		oh.RefusalUnless(pending, "CONFLICT", "not_pending", linkRefusal))))
}
