// participant-remove — handler for `participant.remove`.
// Either an admin removing another user, or a user leaving themselves.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	AdminUserID    string `json:"admin_user_id,omitempty"` // empty for self-leave
	TargetUserID   string `json:"target_user_id"`
	RemovedAt      string `json:"removed_at"`
	// A self-leave's departure, signed onto the group's chain and
	// carried here so link and departure commit together — see
	// oramahost/groupstatelink.go. Optional: a departure that could not be
	// signed still leaves.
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
	if req.ConversationID == "" || req.TargetUserID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id and target_user_id required", false)
		return
	}
	if req.RemovedAt == "" {
		oh.AckError("VALIDATION_FAILED", "removed_at required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	link := req.GroupStateLink
	if link != nil {
		// Only a member can sign their own departure; an admin's removal of
		// someone else is signed by the admin, who stays a member, and travels
		// as an ordinary group-state.publish.
		if caller != req.TargetUserID {
			oh.AckError("VALIDATION_FAILED", "a group_state_link is carried only by a self-leave", false)
			return
		}
		if !link.Valid() {
			oh.AckError("VALIDATION_FAILED",
				"group_state_link needs seq > 0, link_blob, author_sig and created_at", false)
			return
		}
	}

	// Right after auth, before every gate:
	// a departure this caller made and sends again is answered as it was —
	// never refused because they are no longer an admin, or no longer in the
	// group it took them out of. The key names what it always did: the
	// conversation, the member and the instant of the departure.
	w, done := oh.BeginWrite("participant.remove", caller,
		oh.RequestKey(req.ConversationID, "remove", req.TargetUserID, req.RemovedAt), req.digested())
	if done {
		return
	}

	// Self-leave is always allowed; admin-remove requires OWNER/ADMIN role.
	// An admin is removed by the owner alone, as an admin is
	// demoted (participant-demote) and banned (group-ban) by the owner alone.
	// Read here to name the refusal; the commit's guard is the authority.
	if caller != req.TargetUserID {
		callerRole, ok := oh.GoverningRoleOf(req.ConversationID, caller)
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not read the caller's role", true)
			return
		}
		if callerRole == "" {
			oh.AckErrorWithDetails("AUTH_FORBIDDEN", "only OWNER or ADMIN can remove others", false,
				map[string]interface{}{"reason": oh.ReasonNotAnAdmin})
			return
		}
		// And never the group's owner: no admin takes the owner out
		// of the group or of one of its rooms. The owner leaves by handing the
		// group over or deleting it (below, and oramahost/ownerleave.go).
		if !oh.RefuseOwnerRemoval(req.ConversationID, req.TargetUserID) {
			return
		}
		targetRole, ok := oh.GoverningRoleOf(req.ConversationID, req.TargetUserID)
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not read the target's role", true)
			return
		}
		if targetRole == "ADMIN" && callerRole != "OWNER" {
			oh.AckErrorWithDetails("AUTH_FORBIDDEN", "only the OWNER can remove an admin", false,
				map[string]interface{}{"reason": oh.ReasonOnlyOwnerRemovesAdmin})
			return
		}
	}
	// A group's owner leaves by handing it over or deleting it (oramahost/ownerleave.go).
	if caller == req.TargetUserID && !oh.RefuseOwnerLeave(req.ConversationID, caller) {
		return
	}

	// A signed departure claims the link's position in the departure's own
	// commit (oramahost/groupstatelink.go). A position another link holds now
	// is refused here, by name; one taken between this read and the commit
	// fails the claim, and the commit with it, and is answered the same
	// (claimTaken). A position this caller's own link holds is no proof this
	// departure made it — another change of theirs may have (a departure from
	// this group before a return) — so it goes to the commit too: a run of
	// THIS request that committed first fails it at the record, and is
	// answered from it; another change's fails it at the claim.
	if link != nil {
		pos, ok := oh.GroupStateLinkPosition(req.ConversationID, caller, *link)
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not read the group state chain", true)
			return
		}
		if pos == oh.PositionTaken {
			oh.AckLinkPositionTaken()
			return
		}
		// A link no member would accept is refused, departure and all: the
		// client sends the departure again without it (departureSigning).
		if pos == oh.PositionFree && !link.GuardDeparture(req.ConversationID, caller) {
			return
		}
	}

	// ONE commit: the departure, stamped with the conversation seq it
	// is announced at; the member's privacy exceptions ended
	// (left behind, they would apply again the moment the member
	// rejoins); every room of the group left (oramahost/rooms.go: a member
	// still in a room keeps receiving it — a content leak — which is what a
	// room leave after the commit left behind when it failed); the link; the
	// event; and a copy to every topic that must hear of it.
	//
	// GUARDED on the member still being in the group, read once before
	// anything changes. The old `left_at IS NULL` miss was announced anyway —
	// a departure of someone already gone, at a seq of its own, over a return
	// since. A miss now is a member who left, or was removed, another way:
	// answered done, with no event, no link and no seq.
	home := "conversation/" + req.ConversationID
	applied := w.Applied()
	// The departure itself is oh.RemoveMember, shared with group-ban: the row
	// left, the role ended with the membership, the exceptions ended, every room left, and the copies to every topic that must hear.
	removal := oh.RemoveMember(w, req.ConversationID, req.TargetUserID, req.RemovedAt)
	var change []oh.DBOp
	if link != nil {
		// No ON CONFLICT: a taken position fails the commit whole. Only where
		// the departure applies — a link without its departure would sign out
		// a member the server still holds.
		change = append(change, oh.InsertGroupStateLinkWhereOp(req.ConversationID, caller, *link,
			applied.SQL, applied.Args...))
	}
	change = append(change, removal.Change...)
	owe := removal.Owe
	if link != nil {
		// The chain moved with the departure: every remaining member pulls it,
		// so the next send by anyone mints under the head without the leaver —
		// and so do the leaver's own devices. Once each (the announcement this
		// replaces appended every event twice).
		owe = append(owe, w.OweGroupStateChange(home, req.ConversationID, link.Seq)...)
		owe = append(owe, w.OweTo(home, oh.GroupStateCopy(req.ConversationID, link.Seq),
			[]string{"user/" + req.TargetUserID + "/feed"})...)
	}
	owe = append(owe, removal.RoomsOwe...)

	// The guard: the target still in the group, read once as the commit starts.
	// A removal of someone else asks a second fact there: the target
	// is not the group's owner. The early read above names the refusal; this is
	// the authority — a hand-over that makes the target the owner between that
	// read and this commit finds nothing removed. Two facts, two answers: a
	// member gone already is done, as before; the owner is the refusal the read
	// would have given, recorded and given again to every later run. The
	// client sees AUTH_FORBIDDEN `owner_not_removable`, final.
	//
	// A self-leave has no such fact: its owner is held by RefuseOwnerLeave.
	inGroup := oh.Cond{
		SQL: `EXISTS (SELECT 1 FROM conversation_participants
		       WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL)`,
		Args: []interface{}{req.ConversationID, req.TargetUserID},
	}
	//
	// And the caller's right: an accepted, current owner
	// or admin of the governing group as the commit starts — a demotion or a
	// removal of the caller landing after the read above removes no one — and,
	// for an admin target, its owner. Each refused by its own name.
	guard, missed := inGroup, oh.Done(nil)
	if caller != req.TargetUserID {
		notOwner := oh.OwnerRemovalGuard(req.ConversationID, req.TargetUserID)
		authority := oh.AdminRemovalAuthority(req.ConversationID, caller, req.TargetUserID)
		guard = oh.AndCond(oh.AndCond(authority, inGroup), notOwner)
		missed = oh.AdminRemovalRefusal(req.ConversationID, caller, req.TargetUserID,
			oh.OwnerRemovalRefusal(req.ConversationID, req.TargetUserID, oh.Done(nil)))
	}

	// The group's topic hears of a MEMBER's departure only (MemberDepartedHere):
	// a join request this commit ended — a withdrawal — is admins-only data,
	// told on the group's admins' topic by RemoveMember. The payload
	// is the departure as every copy of it says it, built from the row the
	// commit left.
	heard := oh.MemberDepartedHere(req.ConversationID, req.TargetUserID, req.RemovedAt)
	departed := `FROM conversation_participants p
	        WHERE p.conversation_id = ? AND p.user_id = ? AND p.left_at = ?
	          AND p.server_seq = (SELECT next_seq FROM event_seq WHERE topic = ?)
	          AND ` + heard.SQL
	departedArgs := append([]interface{}{req.ConversationID, req.TargetUserID, req.RemovedAt, home},
		heard.Args...)
	event := w.EventFrom(home, "participant.removed",
		`json_object('conversation_id', p.conversation_id, 'user_id', p.user_id, 'left_at', p.left_at,
		             'server_timestamp', (unixepoch('now') * 1000))`,
		departed, departedArgs, removal.IDs, oh.StampServerSeq)

	// The event and its wake, only where it was appended: a withdrawal wakes the
	// group's topic with nothing (oh.HomeEventWhereAppended).
	owe = append(w.HomeEventWhereAppended(home, event), owe...)

	w.Commit(oh.Write{
		Home:   home,
		Guard:  guard,
		Marks:  removal.Marks,
		Change: change,
		Owe:    owe,
		Taken:  claimTaken(link),
	}, oh.Done(nil), missed)
}

// claimTaken answers a commit that broke a key at its first statement — the
// link's claim, when the departure carries one: the position was taken
// between the read and the commit, and the client signs again on the head that
// won. It is named as the read above names it (LinkPositionTaken), so a lost
// race and a lost position are one answer. nil without a link: no statement of
// the change can break a key then.
func claimTaken(link *oh.GroupStateLink) func(int) bool {
	if link == nil {
		return nil
	}
	return linkClaimTaken
}

func linkClaimTaken(change int) bool {
	if change != 0 {
		return false
	}
	oh.AckLinkPositionTaken()
	return true
}
