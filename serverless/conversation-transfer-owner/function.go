// conversation-transfer-owner — handler for `conversation.transfer-owner`.
//
// Let a group OWNER leave WITHOUT deleting the group by handing
// ownership to an existing ADMIN. This is an atomic "transfer + old owner
// leaves": the successor becomes OWNER and the old owner's participant row is
// marked left in the SAME commit. Doing both atomically avoids the dangerous
// "transfer failed, then the follow-up leave runs as the still-owner and deletes
// the whole group" race a two-op flow would have.
//
// OWNER-only. The successor MUST already be an ADMIN (so they are paid-tier +
// vetted); a defense-in-depth paid-tier check mirrors participant-promote.
//
// Ownership authority in this codebase is `conversations.created_by` (client
// isOwner, delete-auth, tier gates, group counts all key on it), so the transfer
// UPDATEs created_by AND sets the successor role to OWNER. The hand-over, the
// old owner's rooms, the chain link, the event, every member's copy and the
// write's record are ONE commit.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	NewOwnerUserID string `json:"new_owner_user_id"`
	Nonce          string `json:"nonce"`
	// The hand-over, signed onto the group's chain and carried here — see
	// oramahost/groupstatelink.go. REQUIRED: the old owner drops itself and
	// crowns the successor in one link. Unsigned, the chain would go on naming
	// an owner who is gone, and nobody could sign the change that replaces them.
	GroupStateLink *oh.GroupStateLink `json:"group_state_link,omitempty"`
}

// digested is the request as its digest tells it apart: without its group
// state link, which the outbox signs as it sends and may sign again between
// two sends of the same request (roleChangeSigning). The link is what the
// commit claims, never what the request is.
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
	if req.ConversationID == "" || req.NewOwnerUserID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id and new_owner_user_id required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if req.NewOwnerUserID == caller {
		oh.AckError("VALIDATION_FAILED", "new owner must be a different user", false)
		return
	}
	if req.Nonce == "" {
		oh.AckError("VALIDATION_FAILED", "nonce required", false)
		return
	}

	// A transfer made already is answered as it was BEFORE the checks below:
	// they describe the group as it was
	// before the transfer, and after it the caller is no longer the owner — a
	// retry whose first reply was lost was refused AUTH_FORBIDDEN for a
	// transfer that had landed, and the client rolled back an ownership change
	// that stood. The key names what it always did: the group, the successor
	// and the nonce (the caller is the record's own).
	w, done := oh.BeginWrite("conversation.transfer-owner", caller,
		oh.RequestKey(req.ConversationID, "transfer-owner", req.NewOwnerUserID, req.Nonce), req.digested())
	if done {
		return
	}

	// Caller must be the current owner (created_by) of a GROUP. A read that
	// failed is said, never taken for "no such group".
	var convRows []struct {
		Type      string `json:"conversation_type"`
		CreatedBy string `json:"created_by"`
		Deleted   int    `json:"deleted"`
	}
	if !oh.DBQueryInto(
		`SELECT conversation_type, created_by,
		        (deleted_at IS NOT NULL OR COALESCE(status, '') = 'DELETED') AS deleted
		 FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{req.ConversationID}, &convRows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the conversation", true)
		return
	}
	// A group its owner deleted keeps its created_by, and was handed over
	// "again" by a transfer sent from another device: announced to nobody left
	// in it, over a delete every device had applied.
	if len(convRows) == 0 || convRows[0].Deleted == 1 {
		oh.AckError("NOT_FOUND", "conversation not found", false)
		return
	}
	if convRows[0].Type != "GROUP" {
		oh.AckError("VALIDATION_FAILED", "ownership transfer applies to groups only", false)
		return
	}
	if convRows[0].CreatedBy != caller {
		oh.AckError("AUTH_FORBIDDEN", "only the current owner can transfer ownership", false)
		return
	}

	// Successor MUST be an existing, non-left ADMIN of this group.
	var targetRows []struct {
		Role string `json:"role"`
	}
	if !oh.DBQueryInto(
		`SELECT role FROM conversation_participants
		 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
		   AND `+oh.AcceptedMemberSQL+` LIMIT 1`,
		[]interface{}{req.ConversationID, req.NewOwnerUserID}, &targetRows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the new owner's membership", true)
		return
	}
	if len(targetRows) == 0 {
		oh.AckError("NOT_FOUND", "new owner is not a member of this group", false)
		return
	}
	if targetRows[0].Role != "ADMIN" {
		oh.AckError("AUTH_FORBIDDEN", "new owner must be an existing admin", false)
		return
	}

	// Defense-in-depth: OWNER requires a paid tier (admins already are; mirrors
	// the participant-promote gate so a modified client can't hand ownership to a
	// FREE user).
	newOwnerTier, err := oh.ResolveTier(req.NewOwnerUserID)
	if err != nil {
		oh.AckTierReadFailed(err)
		return
	}
	if !oh.RequiresPaidTier(newOwnerTier) {
		oh.AckError("TIER_GATE", "only Premium or VIP members can become the owner", false)
		return
	}

	// The signed hand-over claims its position INSIDE the transfer's commit,
	// where the transfer applies — so a refused transfer writes no link (a link
	// without its transfer would crown an admin the rows do not, and sign out an
	// owner who stayed), and a position another link holds fails the claim and
	// the whole commit (oramahost/groupstatelink.go). A position another link
	// holds now is refused here, by name; one taken between this read and the
	// commit is answered the same (claimTaken). The caller's own link at the
	// position goes to the commit too: a run of THIS request that committed
	// first fails it at the record, and is answered from it.
	carried, ok := oh.CheckRoleChangeLink(req.ConversationID, caller, req.GroupStateLink,
		func(l oh.GroupStateLink) bool {
			// A link no member would accept, or one that crowns anyone but the
			// successor named here, is refused, transfer and all.
			return l.GuardHandover(req.ConversationID, caller, req.NewOwnerUserID)
		})
	if !ok {
		return
	}
	link := &carried.Link

	// Everyone told, read BEFORE the commit: the commit takes the old owner
	// out, and their devices can read only their feed copy once out. Every
	// participant, pending invitees among them (GroupAudienceFor).
	audience, ok := oh.GroupAudienceFor(req.ConversationID, caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the conversation's members", true)
		return
	}

	// One instant for the old owner's leave, the group's and its rooms'.
	leftAt := oh.NowIso()

	// === ONE commit ==============================================
	// GUARDED on the caller still owning the group, read once before anything
	// changes — the one fact OwnerHandoverOps is itself conditioned on
	// (`created_by = old owner`), so a refused transfer changes nothing there
	// either: its statements match no row once ownership moved, and the old
	// owner whose ownership moved has left already (a transfer or a vanish
	// takes them out), so the exceptions it ends are gone. The guard holds the
	// record, the seq, the claim, the rooms, the event and every copy; the
	// helper's own checks hold its statements, which take no condition. The
	// miss used to be unchecked: a second transfer by the same owner (another
	// device) announced a hand-over that never happened.
	//
	// Every copy carries the CONVERSATION topic's seq as server_seq: the old
	// owner's devices can read only their feed copy once out, and a membership
	// close with no seq on the conversation axis cannot show it is not a replay
	// of a leave since undone — so it closes nothing for good and erases
	// nothing (conversationAxisSeq).
	home := audience.ConvTopic
	applied := w.Applied()
	// The old owner leaves the group's ROOMS too, as any departure does
	// (participant-remove), in the same commit. Left out, they stayed an active
	// member of every room: the server kept fanning room messages to someone
	// who had left, and when they came back the room's join floor was never
	// reset — so they were served the room's whole history, keyed to nothing
	// they could ever hold (seen on a phone).
	rooms := oh.LeaveRooms(w, req.ConversationID, caller, leftAt)
	// First, so a taken position fails before anything else (linkClaimTaken).
	change := []oh.DBOp{oh.InsertGroupStateLinkWhereOp(req.ConversationID, caller, *link,
		applied.SQL, applied.Args...)}
	change = append(change, oh.OwnerHandoverOps(req.ConversationID, caller, req.NewOwnerUserID, leftAt, applied)...)
	change = append(change, rooms.Change...)

	data := map[string]interface{}{
		"conversation_id":   req.ConversationID,
		"new_owner_user_id": req.NewOwnerUserID,
		"old_owner_user_id": caller,
		"server_timestamp":  oh.NowMillis(),
	}
	ids := map[string]string{
		"conversation_id":   req.ConversationID,
		"new_owner_user_id": req.NewOwnerUserID,
		"old_owner_user_id": caller,
	}
	owe := w.OweTo(home, audience.FeedCopy("conversation.owner-changed", data, ids, true), audience.FeedTopics)
	// The chain moved with the hand-over: every member pulls it — and so do the
	// old owner's own devices, out of the group by then. Once each (the
	// announcement this replaces appended every event twice).
	owe = append(owe, w.OweGroupStateChange(home, req.ConversationID, link.Seq)...)
	owe = append(owe, w.OweTo(home, oh.GroupStateCopy(req.ConversationID, link.Seq),
		[]string{"user/" + caller + "/feed"})...)
	owe = append(owe, rooms.Owe...)

	w.Commit(oh.Write{
		Home: home,
		// Two facts, read once as the commit starts: the caller still owns the
		// group, and the successor is still one of its admins — a demotion
		// landing after the gate above must not be handed the group. Each refused by its own name.
		Guard: oh.Cond{
			SQL: `EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND created_by = ?)
			      AND ` + oh.SuccessorAdminSQL,
			Args: []interface{}{req.ConversationID, caller, req.ConversationID, req.NewOwnerUserID},
		},
		Marks:  rooms.Marks,
		Change: change,
		Event:  w.Event(home, "conversation.owner-changed", data, ids, oh.StampServerSeq),
		Owe:    owe,
		Taken:  linkClaimTaken,
	}, oh.Done(map[string]interface{}{
		"conversation_id":   req.ConversationID,
		"new_owner_user_id": req.NewOwnerUserID,
	}), oh.RefusedFrom(`CASE WHEN NOT EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND created_by = ?)
	                        THEN `+oh.RefusalSQL("AUTH_FORBIDDEN", "not_owner")+`
	                        ELSE `+oh.RefusalSQL("AUTH_FORBIDDEN", "successor_not_admin")+` END`,
		req.ConversationID, caller))
}

// linkClaimTaken answers a commit that broke a key at its first statement —
// the link's claim: the position was taken between the read and the commit,
// and the client signs again on the head that won. Named as the read above
// names it (LinkPositionTaken), so a lost race and a lost position are one
// answer.
func linkClaimTaken(change int) bool {
	if change != 0 {
		return false
	}
	oh.AckLinkPositionTaken()
	return true
}
