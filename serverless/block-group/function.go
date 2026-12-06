// block-group — handler for `block.group`. Sets the pair's group block (future
// invites cannot re-add the blocker) and leaves the group: blocking a group, an
// invitation in practice, is declining it.
//
// Two facts ride one request and each stands on its own axis:
//   - the block is the state of the pair (oramahost/blocks.go),
//     taken only from a device that knew the pair's last change: a block queued
//     while another device unblocked the group is refused `stale_write`, and
//     with it the leave — the device converges to the server's membership;
//   - the leave is a membership change, on the conversation's axis, and only if
//     the member's row is the one the device saw (compare-and-set on
//     `member_seq`): a row that moved since is newer than this leave, which is
//     then stale and changes nothing. The answer says which (`left`), so the
//     device can tell.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ChangeID       string  `json:"change_id"`
	UserID         string  `json:"user_id"`
	ConversationID string  `json:"conversation_id"`
	BlockedAt      string  `json:"blocked_at"`
	BaseSeq        *uint64 `json:"base_seq"`
	// What the device held of the member's row when it blocked, one of three:
	//   - member_seq: the row's server_seq — the leave holds only on that row;
	//   - member_pending: its own row the server had not answered yet — the
	//     leave stands on nothing the server moved since, and holds;
	//   - neither: no row — there is nothing it meant to leave.
	MemberSeq     *uint64 `json:"member_seq"`
	MemberPending bool    `json:"member_pending"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ChangeID == "" || req.UserID == "" || req.ConversationID == "" || req.BlockedAt == "" {
		oh.AckError("VALIDATION_FAILED", "change_id, user_id, conversation_id, blocked_at required", false)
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

	// Right after auth, before the owner gate: the
	// change id is the request, and every send of it is answered as the first
	// was — the block's standing and the member's, as its commit wrote them.
	w, done := oh.BeginWrite("block.group", caller, req.ChangeID, req)
	if done {
		return
	}
	// Blocking a group leaves it, so its owner is refused here as a self-leave
	// is (oramahost/ownerleave.go) — before anything is written,
	// and before the block is charged to the owner's budget.
	if !oh.RefuseOwnerLeave(req.ConversationID, req.UserID) {
		return
	}
	if !oh.AckBlockBudgetSpent(caller) {
		return
	}
	commit(w, caller, req)
}

// What the answer says of the member, three facts that must not share one
// word: they left in THIS change (the leave applied); they are still in (the
// row had moved since the device saw it — the leave was stale); or they are
// not a member at all (already out, invitation gone, no row). A send of the
// same block again is answered as the first was, so "left, and back since" is
// no longer a fourth: it is the first send's "left".
const membershipSQL = `json_object('membership', CASE
	    WHEN EXISTS (SELECT 1 FROM commit_marks WHERE key = ? AND name = 'left') THEN 'left'
	    WHEN EXISTS (SELECT 1 FROM conversation_participants
	                 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL) THEN 'still_in'
	    ELSE 'not_member' END)`

func groupBlockedNotices(req request) []oh.BlockNotice {
	return []oh.BlockNotice{{
		Topic: oh.BlocksTopic(req.UserID), Type: "group.blocked",
		Data: map[string]interface{}{
			"v":               oh.BlockEventVersion,
			"user_id":         req.UserID,
			"conversation_id": req.ConversationID,
			"blocked_at":      req.BlockedAt,
		},
	}}
}

// nameOp records the group's name on the block, once, in the commit that makes
// it (migration 0101): the device keeps the name with the block,
// since the erase of a group this user left clears the conversation's, and the
// blocks reconcile hands it to a device that never held the group. Only a name
// the person could already see — a public group's, or one they had a row in
// (invited, member, requested) — and never a rename after: read from the live
// conversation, the reconcile told anyone who blocked a group by its id its
// current name.
func nameOp(w oh.ClientWrite, req request) oh.DBOp {
	applied := w.Applied()
	return oh.Exec(
		`UPDATE group_blocks
		    SET name = (SELECT c.name FROM conversations c
		                 WHERE c.conversation_id = ?
		                   AND (c.is_public = 1
		                        OR EXISTS (SELECT 1 FROM conversation_participants p
		                                    WHERE p.conversation_id = c.conversation_id
		                                      AND p.user_id = ?)))
		  WHERE user_id = ? AND conversation_id = ? AND name IS NULL AND `+applied.SQL,
		append([]interface{}{req.ConversationID, req.UserID, req.UserID, req.ConversationID}, applied.Args...)...,
	)
}

// commit makes the block and its leave in ONE commit: the instance and its
// notice (oramahost/blockwrite.go), the group's name on it, then the leave —
// only where it applies (leave.go) — with the member's rooms, the departure on
// the conversation's topic and every copy of it owed. The answer is built at
// the commit's end, from what it wrote.
func commit(w oh.ClientWrite, caller string, req request) {
	block := oh.BlockValue{
		Kind: oh.BlockGroup, Owner: req.UserID, Target: req.ConversationID, At: req.BlockedAt,
	}
	d, ok := block.Decide(caller, req.BaseSeq)
	if !ok {
		return
	}
	ids := map[string]string{"conversation_id": req.ConversationID}
	alive := block.AliveCond()
	part := oh.BlockChange(w, d, block, false, groupBlockedNotices(req), ids)
	left := leftCond(w)
	rooms := oh.LeaveRoomsWhere(w, req.ConversationID, req.UserID, req.BlockedAt, left)
	change := append([]oh.DBOp{}, part.Change...)
	change = append(change, nameOp(w, req))
	change = append(change, leaveOps(w, req)...)
	// The rooms are marked after the group row's leave they ride on.
	change = append(change, rooms.Marks...)
	change = append(change, rooms.Change...)
	change = append(change, departureOp(w, req))
	owe := append([]oh.DBOp{}, part.Owe...)
	owe = append(owe, departureCopies(w, req)...)
	owe = append(owe, rooms.Owe...)
	w.Commit(oh.Write{
		Home:   oh.BlocksTopic(req.UserID),
		Guard:  d.Within(alive),
		Change: change,
		Owe:    owe,
	}, oh.BlockAnswer(block, false, membershipSQL, w.Key(), req.ConversationID, req.UserID),
		d.RefusalOr(alive, oh.Refused("NOT_FOUND", oh.BlockReasonTargetGone)))
}
