// group-unban — handler for `group.unban`.
//
// An owner or admin lifts a person's ban from the group: the row goes, and the
// person can ask to join again and finds the group in search. Nothing is
// restored for them: a member removed by the ban stays out, and a request they
// made is not revived.
//
// The same state as the ban, so the same rule: taken only from an
// admin who knew the last word on this person, refused `stale_write` by name
// otherwise. The decision survives the row — an unban deletes the ban and keeps
// the memory of who decided it, so a ban queued before the unban and sent after
// it is the stale one.
//
// ONE commit: the row deleted, the decision recorded, the event on the
// group's admins' topic, and the write's record.
// An unban of a person who is not banned changes nothing and announces nothing:
// answered done, with no event and no seq.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ChangeID       string `json:"change_id"`
	ConversationID string `json:"conversation_id"`
	UserID         string `json:"user_id"`
	// How far the deciding device had read the group's topic when the admin
	// decided: a pointer, because 0 is an answer and absent is not.
	BaseSeq *uint64 `json:"base_seq"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ChangeID == "" || req.ConversationID == "" || req.UserID == "" {
		oh.AckError("VALIDATION_FAILED", "change_id, conversation_id, user_id required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// The admins' topic is the home: the lifting, like the ban, is for the group's
	// owner and admins alone (oh.GroupAdminsTopic), and nothing else changes.
	home := oh.GroupAdminsTopic(req.ConversationID)
	w, done := oh.BeginWrite("group.unban", caller,
		oh.RequestKey(req.ConversationID, "unban", req.UserID, req.ChangeID), req)
	if done {
		return
	}
	d, ok := oh.Decide(caller, home, oh.GroupBanKind, req.UserID, nil, req.BaseSeq)
	if !ok {
		return
	}
	if !oh.RefuseNotAGroup(req.ConversationID) {
		return
	}
	callerRole, ok := oh.AcceptedRoleOf(req.ConversationID, caller)
	if !ok {
		return
	}
	if callerRole != "OWNER" && callerRole != "ADMIN" {
		oh.AckErrorWithDetails("AUTH_FORBIDDEN", "only OWNER or ADMIN can lift a ban", false,
			map[string]interface{}{"reason": oh.ReasonBanNotPermitted})
		return
	}

	applied := w.Applied()
	data := map[string]interface{}{
		"conversation_id": req.ConversationID,
		"user_id":         req.UserID,
		"lifted_by":       caller,
	}
	ids := map[string]string{"conversation_id": req.ConversationID, "user_id": req.UserID}

	// The commit's guard: an admin still, the person banned still. The admin
	// fact is the authority (an admin demoted between the read and the commit
	// lifts nothing); the ban's absence is "done already".
	stands := oh.Cond{
		SQL:  `EXISTS (SELECT 1 FROM group_bans WHERE conversation_id = ? AND user_id = ?)`,
		Args: []interface{}{req.ConversationID, req.UserID},
	}
	admin := oh.Cond{
		SQL: `EXISTS (SELECT 1 FROM conversation_participants
		       WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
		         AND role IN ('OWNER', 'ADMIN') AND ` + oh.AcceptedMemberSQL + `)`,
		Args: []interface{}{req.ConversationID, caller},
	}
	guard := oh.Cond{SQL: admin.SQL + ` AND ` + stands.SQL, Args: append(append([]interface{}{}, admin.Args...), stands.Args...)}

	w.Commit(oh.Write{
		Home:  home,
		Guard: d.Within(guard),
		Change: []oh.DBOp{
			oh.Exec(`DELETE FROM group_bans WHERE conversation_id = ? AND user_id = ? AND `+applied.SQL,
				append([]interface{}{req.ConversationID, req.UserID}, applied.Args...)...),
			d.Record(w),
		},
		// On the admins' topic alone, like the ban (group-ban): members never receive
		// a ban row, and two streams of one value would let a replay bring a lifted
		// ban back.
		Event: w.Event(home, "group.ban_lifted", data, ids, oh.StampServerSeq),
	}, oh.Done(nil), d.RefusalOr(guard, unbanRefusal(admin)))
}

// unbanRefusal is the answer of an unban whose own guard missed: the caller is
// no admin (refused by name), else the person was not banned (done already).
func unbanRefusal(admin oh.Cond) oh.Answer {
	not := oh.RefusalSQL("AUTH_FORBIDDEN", oh.ReasonBanNotPermitted)
	return oh.RefusedFrom(`CASE WHEN `+admin.SQL+` THEN json_object('result', json_object())
	        ELSE `+not+` END`, admin.Args...)
}
