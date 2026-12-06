// participant-promote — handler for `participant.promote`.
// Promote a MEMBER to ADMIN. OWNER-only. The promotion carries its link on the
// group's chain and lands with it or not at all (oramahost/groupstatelink.go).
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	AdminUserID    string `json:"admin_user_id"`
	TargetUserID   string `json:"target_user_id"`
	Nonce          string `json:"nonce"`
	// How far the deciding device had read the conversation's topic when the
	// admin decided: a pointer, because 0 is an answer and
	// absent is not.
	BaseSeq *uint64 `json:"base_seq"`
	// The promotion signed onto the group's chain by the owner's device as it
	// sends: REQUIRED. The role every member judges acts by is the chain's, and
	// the role the server gates on is the row's; they move in one commit.
	GroupStateLink *oh.GroupStateLink `json:"group_state_link,omitempty"`
}

// digested is the request as its digest tells it apart: without its link,
// which the outbox signs as it sends and signs again after losing a position.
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
	// The nonce is the request's own part of its key: without one, every
	// change of this member's role would share a key, and a second one be
	// answered as the first.
	if req.Nonce == "" {
		oh.AckError("VALIDATION_FAILED", "nonce required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Right after auth, before the gates:
	// a change this caller made and sends again is answered as it was — never
	// refused because the role it gave, or the caller's own, has moved since.
	w, done := oh.BeginWrite("participant.promote", caller,
		oh.RequestKey(req.ConversationID, "promote", req.TargetUserID, req.Nonce), req.digested())
	if done {
		return
	}
	// What the deciding device knew of this member's role:
	// judged in the commit below, after the record answered a replay.
	home := "conversation/" + req.ConversationID
	d, ok := oh.Decide(caller, home, "member-role", req.TargetUserID, nil, req.BaseSeq)
	if !ok {
		return
	}

	// A role is a group's: a room, whose own rows are never authority,
	// is refused before any role is read off it.
	if !oh.RefuseNotAGroup(req.ConversationID) {
		return
	}

	// Only OWNER can promote. A read that failed is said, never taken for a
	// refusal.
	callerRole, ok := roleOf(req.ConversationID, caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the caller's role", true)
		return
	}
	if callerRole != "OWNER" {
		oh.AckError("AUTH_FORBIDDEN", "only OWNER can promote", false)
		return
	}
	// The target must be an ACCEPTED member of the group: an invitation or a join request still pending, or a returning
	// member who has not accepted again, holds no seat and is made admin of
	// nothing. Nor its owner, whose role moves only by a hand-over. Told apart from "an admin already", which the
	// commit's guard answers as done: a promotion that cannot be made and one
	// made already are two facts, and the client reconciles on the first.
	targetRole, ok := roleOf(req.ConversationID, req.TargetUserID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the target's membership", true)
		return
	}
	if targetRole == "" {
		oh.AckError("NOT_FOUND", "target is not an accepted member of this group", false)
		return
	}
	if targetRole == "OWNER" {
		oh.AckError("VALIDATION_FAILED", "the owner's role changes only by a hand-over", false)
		return
	}

	// Admin role requires a paid tier. The OWNER may not delegate ADMIN to a
	// FREE member — admin powers (moderation, member management, group settings)
	// are a paid capability, and a FREE admin would then be blocked by the
	// per-action tier gates ("made a FREE user admin, they can't do anything").
	// Authoritative gate; the client mirrors it (gates.ts canBeGroupAdmin) but a
	// modified client can't bypass this. demote (participant-demote) is never
	// tier-gated — a downgraded admin can always be demoted.
	targetTier, err := oh.ResolveTier(req.TargetUserID)
	if err != nil {
		oh.AckTierReadFailed(err)
		return
	}
	if !oh.RequiresPaidTier(targetTier) {
		oh.AckError("TIER_GATE", "only Premium or VIP members can be made an admin", false)
		return
	}

	// The promotion's link, judged before the commit claims its position: the
	// chain's rule (only the owner moves a role), and exactly this target to
	// ADMIN. A position taken is answered by name, and the owner's device signs
	// again on the head that won.
	carried, ok := oh.CheckRoleChangeLink(req.ConversationID, caller, req.GroupStateLink,
		func(l oh.GroupStateLink) bool {
			return l.GuardRoleChange(req.ConversationID, caller, req.TargetUserID, "ADMIN")
		})
	if !ok {
		return
	}

	// ONE commit: the role, stamped with the conversation seq it is
	// announced at, its event on the conversation topic and a
	// copy to every participant's feed — idle clients hold only their feed
	// (#8) — each built from the row as the commit wrote it, its server_seq
	// the conversation's (#6/#14).
	//
	// GUARDED on the target still being a current MEMBER, read once before
	// anything changes. It used to be an UPDATE ... AND role = 'MEMBER' whose
	// miss was announced anyway: a promotion that changed nothing told every
	// member a role at a seq it never held. A miss now is a member made an
	// admin another way (or gone in the instant since the gate): answered done,
	// with no event and no seq — the client's row already says ADMIN.
	applied := w.Applied()
	ids := map[string]string{
		"conversation_id": req.ConversationID,
		"user_id":         req.TargetUserID,
		"role":            "ADMIN",
	}
	feeds := oh.ParticipantFeeds(req.ConversationID)
	// TAKEN ONLY FROM AN ADMIN WHO KNEW THE LAST CHANGE OF THIS ROLE (oramahost/decisions.go). Promote and demote are one value, the
	// member's role; two admins are two deciders, as two devices of one are. A
	// promotion queued on a phone that never saw another admin's later change of the
	// role is refused `stale_write` — the role stays the later decision on
	// every device. The member guard keeps its own answer (done) when it is
	// the one that fails.
	member := oh.Cond{
		SQL: `EXISTS (SELECT 1 FROM conversation_participants
		       WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL AND role = 'MEMBER'
		         AND ` + oh.AcceptedMemberSQL + `)`,
		Args: []interface{}{req.ConversationID, req.TargetUserID},
	}
	// THE ROLE AND ITS LINK, ONE COMMIT: the link is claimed first — a position
	// another link took since the read fails the commit whole (Taken) — and only
	// where the promotion applies, so a refused or stale promotion leaves no link
	// naming an admin the rows do not.
	var change []oh.DBOp
	if carried.Claim {
		change = append(change, oh.InsertGroupStateLinkWhereOp(req.ConversationID, caller, carried.Link,
			applied.SQL, applied.Args...))
	}
	change = append(change, oh.Exec(
		`UPDATE conversation_participants
			 SET role = 'ADMIN', server_seq = `+oh.RowSeqSQL()+`
			 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL AND `+applied.SQL,
		append([]interface{}{home, req.ConversationID, req.TargetUserID}, applied.Args...)...,
	), d.Record(w))
	owe := w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "participant.role-changed", IDs: ids,
		Stamp: oh.StampServerSeq}, oh.RowData{
		Topic: `a.topic`,
		JSON:  oh.ParticipantJSON("p"),
		From: `FROM conversation_participants p JOIN (` + feeds.SQL + `) a
			       WHERE p.conversation_id = ? AND p.user_id = ?`,
		Args: append(append([]interface{}{}, feeds.Args...), req.ConversationID, req.TargetUserID),
	})
	if carried.Claim {
		// The chain moved: every member pulls it, as after any link.
		owe = append(owe, w.OweGroupStateChange(home, req.ConversationID, carried.Link.Seq)...)
	}
	w.Commit(oh.Write{
		Home: home,
		// And the caller still the group's owner as the commit starts: the read above names the refusal; a hand-over
		// landing after it changes no role.
		Guard:  d.Within(oh.AndCond(oh.OwnerStands(req.ConversationID, caller), member)),
		Change: change,
		Event: w.EventFrom(home, "participant.role-changed", oh.ParticipantJSON("p"),
			`FROM conversation_participants p WHERE p.conversation_id = ? AND p.user_id = ?`,
			[]interface{}{req.ConversationID, req.TargetUserID}, ids, oh.StampServerSeq),
		// Every current participant's feed, as the commit leaves the group —
		// never a join request still pending, whose requester was never
		// admitted (ParticipantFeeds).
		Owe:   owe,
		Taken: claimTaken(carried),
	}, oh.Done(nil), oh.OwnerRefusal(req.ConversationID, caller, d.RefusalOr(member, oh.Done(nil))))
}

// claimTaken answers a commit that broke a key at the link's claim, its first
// statement: another link took the position since it was read, nothing was
// applied, and the owner's device signs again on the head that won.
func claimTaken(carried oh.RoleChangeLink) func(int) bool {
	if !carried.Claim {
		return nil
	}
	return func(i int) bool {
		if i != 0 {
			return false
		}
		oh.AckLinkPositionTaken()
		return true
	}
}

// The reads of a role: the caller's and the target's are both read off an
// ACCEPTED row only, never off an invitation or a join request still pending.
const acceptedRoleSQL = `SELECT role FROM conversation_participants
	 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
	   AND ` + oh.AcceptedMemberSQL + ` LIMIT 1`

// roleOf reads the role of `userID`'s accepted membership of `conversationID`,
// "" when there is none. ok=false when it could not be read.
func roleOf(conversationID, userID string) (string, bool) {
	query := acceptedRoleSQL
	var rows []struct {
		Role string `json:"role"`
	}
	if !oh.DBQueryInto(query, []interface{}{conversationID, userID}, &rows) {
		return "", false
	}
	if len(rows) == 0 {
		return "", true
	}
	return rows[0].Role, true
}
