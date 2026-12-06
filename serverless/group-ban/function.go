// group-ban — handler for `group.ban`.
//
// An owner or admin bans a person from the group: the group will not take their
// request, will not be found by them, and — if they are in it — they are
// removed. The ban is the group's fact, kept apart from anyone's personal block
// (migration 0188): it lands in no Blocked Users list, and DMs and calls with
// the person stay as they were. A device that also wants the personal block
// sends `block.user` beside this (blocks have their own home topic, version and
// budget, so they cannot ride this commit).
//
// ONE commit: the ban row, the decision it records,
// the member's removal as participant-remove makes it (oh.RemoveMemberWhere: the
// row, the exceptions, every room, the copies), a pending join request closed
// DECLINED exactly as join-request-reject closes it (its close on the group's
// ADMINS' topic), the ban event on that same topic (group/<id>/admins,
// readable by its owner and admins alone — members never receive a ban row nor a
// request), the ordinary removal on the conversation's topic, and the write's
// record.
//
// THE BANNED PERSON IS NEVER TOLD. What they see is the removal they would see
// anyway, or the decline of a request: neither says why.
//
// TAKEN ONLY FROM AN ADMIN WHO KNEW THE LAST WORD ON THIS PERSON (oramahost/decisions.go): a ban and an unban are one value, the person's. Two
// admins are two deciders, so a ban queued on a phone that never saw another
// admin's unban is refused `stale_write`, by name.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

type request struct {
	// The request's own id (its key in the write's record): a ban, an unban and
	// a ban again of one person are three writes.
	ChangeID       string `json:"change_id"`
	ConversationID string `json:"conversation_id"`
	UserID         string `json:"user_id"`
	// When the person leaves the group, if they are in it: the member's
	// `left_at`, in the shape every departure carries.
	RemovedAt string `json:"removed_at"`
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
	if req.ChangeID == "" || req.ConversationID == "" || req.UserID == "" || req.RemovedAt == "" {
		oh.AckError("VALIDATION_FAILED", "change_id, conversation_id, user_id, removed_at required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller == req.UserID {
		oh.AckReason("VALIDATION_FAILED", "cannot_ban_self", false, nil)
		return
	}

	// Right after auth, before the gates: a ban this caller made and
	// sends again is answered as it was, never refused because they are no
	// admin any more or the person has left since.
	home := "conversation/" + req.ConversationID
	w, done := oh.BeginWrite("group.ban", caller,
		oh.RequestKey(req.ConversationID, "ban", req.UserID, req.ChangeID), req)
	if done {
		return
	}
	// The decision's home is the group's ADMINS' topic, which only its owner and
	// admins read: the ban list is secret at the data level, and `base_seq` is
	// that topic's cursor. The membership change stays on the conversation's axis.
	adminTopic := oh.GroupAdminsTopic(req.ConversationID)
	d, ok := oh.Decide(caller, adminTopic, oh.GroupBanKind, req.UserID, nil, req.BaseSeq)
	if !ok {
		return
	}

	// A ban is a group's: a room follows its group's membership and has no list.
	if !oh.RefuseNotAGroup(req.ConversationID) {
		return
	}
	callerRole, ok := oh.AcceptedRoleOf(req.ConversationID, caller)
	if !ok {
		return
	}
	if callerRole != "OWNER" && callerRole != "ADMIN" {
		oh.AckErrorWithDetails("AUTH_FORBIDDEN", "only OWNER or ADMIN can ban", false,
			map[string]interface{}{"reason": oh.ReasonBanNotPermitted})
		return
	}
	// Never the owner (the same rule as a removal), and an admin only
	// by the owner. Read to name the refusal; the commit asks again.
	if !oh.RefuseOwnerRemoval(req.ConversationID, req.UserID) {
		return
	}
	targetRole, ok := oh.AcceptedRoleOf(req.ConversationID, req.UserID)
	if !ok {
		return
	}
	if targetRole == "ADMIN" && callerRole != "OWNER" {
		oh.AckErrorWithDetails("AUTH_FORBIDDEN", "only the OWNER can ban an admin", false,
			map[string]interface{}{"reason": oh.ReasonBanNotPermitted})
		return
	}

	applied := w.Applied()
	bannedAt := oh.NowMillis()

	// A request still pending is closed as join-request-reject closes it: the
	// requester sees a request that was declined, as they would for any
	// decline. A member or an invitee is removed, below. The two never match
	// the same row: this one leaves it, the removal takes only a row still in.
	decline := oh.Exec(
		`UPDATE conversation_participants
		 SET acceptance_status = 'DECLINED', left_at = ?, server_seq = `+oh.RowSeqSQL()+`
		 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
		   AND acceptance_status = 'PENDING' AND requested_by IS NOT NULL AND `+applied.SQL,
		append([]interface{}{req.RemovedAt, home, req.ConversationID, req.UserID}, applied.Args...)...,
	)
	// The row the removal left, by what only this commit writes: the group's
	// seq and this instant. Whoever is told of a departure is told only where
	// this holds, so a ban of someone who is not in the group announces none.
	left := oh.Cond{
		SQL: `EXISTS (SELECT 1 FROM conversation_participants
		       WHERE conversation_id = ? AND user_id = ? AND left_at = ?
		         AND COALESCE(acceptance_status, 'ACCEPTED') != 'DECLINED'
		         AND server_seq = ` + oh.SeqRefSQL() + `)`,
		Args: []interface{}{req.ConversationID, req.UserID, req.RemovedAt, home},
	}
	removal := oh.RemoveMemberWhere(w, req.ConversationID, req.UserID, req.RemovedAt, left)

	ban := oh.Exec(
		`INSERT INTO group_bans (conversation_id, user_id, banned_by, banned_at, server_seq)
		 SELECT ?, ?, ?, ?, `+oh.SeqRefSQL()+`
		 WHERE `+applied.SQL+`
		 ON CONFLICT(conversation_id, user_id) DO UPDATE SET
		   banned_by = excluded.banned_by,
		   banned_at = excluded.banned_at,
		   server_seq = excluded.server_seq`,
		append([]interface{}{req.ConversationID, req.UserID, caller, bannedAt, adminTopic}, applied.Args...)...,
	)
	// The admins' topic takes a seq of its own in this commit (the commit's home
	// is the conversation, where the membership change stands), only where the
	// ban applies; the ban row, the decision and the event all read it.
	change := oh.SeqAllocWhereOps(adminTopic, applied)
	change = append(change, ban, d.Record(w), decline)
	change = append(change, removal.Change...)

	// The request, as declined, to its requester's inbox, and — a request being
	// admins-only data — to the group's ADMINS' topic, where every
	// owner and admin reads the requests, one promoted later included. Never the
	// conversation's topic: a member hears of no request, opened or closed.
	const declined = `p.conversation_id = ? AND p.user_id = ? AND p.acceptance_status = 'DECLINED'
	        AND p.left_at = ? AND p.server_seq = ` + `(SELECT next_seq FROM event_seq WHERE topic = ?)`
	declinedArgs := []interface{}{req.ConversationID, req.UserID, req.RemovedAt, home}
	declinedIDs := `json_object('conversation_id', p.conversation_id, 'participant_id', p.participant_id)`
	rejected := oh.ParticipantJSON("p")
	owe := w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "join-request.rejected-self",
		Stamp: oh.StampServerSeq}, oh.RowData{
		Topic: `'user/' || p.user_id || '/requests'`, JSON: rejected, IDs: declinedIDs,
		From: `FROM conversation_participants p WHERE ` + declined, Args: declinedArgs,
	})
	owe = append(owe, w.OweJoinRequestEvent(home, "join-request.rejected",
		map[string]string{"conversation_id": req.ConversationID, "user_id": req.UserID},
		`FROM conversation_participants p WHERE `+declined, declinedArgs)...)
	owe = append(owe, removal.Owe...)

	// THE BAN ITSELF RIDES THE ADMINS' TOPIC ALONE (never the conversation's, and
	// no copy anywhere else): members learn nothing of a ban. A second stream of
	// one value would also let a replay bring a lifted ban back, since a device
	// keeps no tombstone. What members see is the ordinary removal, below.
	data := map[string]interface{}{
		"conversation_id": req.ConversationID,
		"user_id":         req.UserID,
		"banned_by":       caller,
		"banned_at":       bannedAt,
	}
	dataJSON, err := json.Marshal(data)
	if err != nil {
		panic("group-ban: the ban could not be encoded: " + err.Error())
	}
	change = append(change, oh.Exec(
		`INSERT INTO events (topic, seq, type, data, server_timestamp)
		 SELECT ?, `+oh.SeqRefSQL()+`, 'group.ban_set', json_set(?, '$.server_seq', `+oh.SeqRefSQL()+`),
		        (unixepoch('now') * 1000)
		 WHERE `+applied.SQL,
		append([]interface{}{adminTopic, adminTopic, string(dataJSON), adminTopic}, applied.Args...)...,
	))
	ids := map[string]string{"conversation_id": req.ConversationID, "user_id": req.UserID}
	owe = append(owe, w.OweTo(home, oh.Copy{Kind: oh.CopyWake, EventType: "group.ban_set", IDs: ids},
		[]string{adminTopic})...)
	owe = append(owe, removal.RoomsOwe...)

	// The conversation topic's event is the ordinary removal, only where this
	// commit removed someone (and nothing at all for a request or a stranger).
	const removedRow = `FROM conversation_participants p
	        WHERE p.conversation_id = ? AND p.user_id = ? AND p.left_at = ?
	          AND COALESCE(p.acceptance_status, 'ACCEPTED') != 'DECLINED'
	          AND p.server_seq = ` + `(SELECT next_seq FROM event_seq WHERE topic = ?)`
	removedEvent := w.EventFrom(home, "participant.removed",
		`json_object('conversation_id', p.conversation_id, 'user_id', p.user_id, 'left_at', p.left_at,
		             'server_timestamp', (unixepoch('now') * 1000))`,
		removedRow, []interface{}{req.ConversationID, req.UserID, req.RemovedAt, home},
		removal.IDs, oh.StampServerSeq)

	// Its wake too, only where it was appended (oh.HomeEventWhereAppended): a ban
	// of a requester or a stranger woke the group's topic naming the person — a
	// member's socket heard of someone the topic never held.
	owe = append(w.HomeEventWhereAppended(home, removedEvent), owe...)

	authority := oh.BanAuthority(req.ConversationID, caller, req.UserID)
	w.Commit(oh.Write{
		Home:   home,
		Guard:  d.Within(authority),
		Marks:  removal.Marks,
		Change: change,
		Owe:    owe,
	}, // The answer says where the ban stands on the ADMINS' topic (`admin_seq`): the
		// answer's `server_seq` is the conversation's, a different axis, and the
		// banning device stamps its own row with this one.
		oh.AnswerFrom(`json_object('result', json_object('admin_seq', `+oh.SeqRefSQL()+`))`, adminTopic),
		d.RefusalOr(authority, oh.Refused("AUTH_FORBIDDEN", oh.ReasonBanNotPermitted)))
}
