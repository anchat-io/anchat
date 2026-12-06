package main

import (
	oh "anchat/serverless/oramahost"
)

// The departure, told only when this commit's leave applied (leftCond), at
// the conversation seq the leave committed at.
//
// A MEMBER'S departure (an invitee's included): the canonical event lives on
// the conversation topic; the SAME event is owed to every remaining
// participant's idle feed too, because the conversation-topic publish reaches
// only members who have the chat open — an idle owner/admin would otherwise
// show the invitation PENDING forever. It is owed to the owners' and admins'
// requests inbox, which their pending-invitation UI follows. And to the
// blocker's own feed as `participant.removed-self`, as a self-leave does: their
// other devices leave on the membership axis, seq-guarded — the block's own
// event says nothing about membership. Every carrier is applied by the same
// seq-guarded handler, so a copy on several is harmless. Each copy is built
// from the rows the commit wrote.
//
// A JOIN REQUEST's end is not a member's departure: a requester
// who blocks the group while the request is pending
// withdraws it, and a request is admins-only data. Its end goes to the group's
// admins' topic as `join-request.closed`, the row as the commit left it — the
// event a withdrawal by participant-remove sends, so the admins learn the
// request was withdrawn and never that a block withdrew it (a block is its
// blocker's to keep). Nothing on the conversation topic, no wake there, nothing
// on any member's feed or admin's requests inbox; the requester's own feed
// hears its own end as before. Decided on the row as the commit left it
// (oh.JoinRequestRowSQL), as RemoveMember decides it.
//
// The conversation's seq still moves for a request's end: the row is stamped
// with it, the axis its request events compare on (oramahost/grouprequests.go).

// departureJSON is the event, over the mark `lm` and the member's row `p`.
const departureJSON = `json_object('conversation_id', lm.ref, 'user_id', p.user_id, 'left_at', p.left_at,
	  'server_seq', (SELECT next_seq FROM event_seq WHERE topic = lm.topic),
	  'server_timestamp', (unixepoch('now') * 1000))`

const departureIDs = `json_object('conversation_id', lm.ref, 'user_id', p.user_id)`

// departureFrom: the mark of this commit's leave and the member's row.
const departureFrom = `FROM commit_marks lm
	JOIN conversation_participants p ON p.conversation_id = lm.ref AND p.user_id = ?`

// memberLeftWhere: this commit's leave applied, and the row it left was a
// member's (or an invitee's) — not a join request. Bound to the commit's key.
var memberLeftWhere = `lm.key = ? AND lm.name = 'left' AND NOT ` + oh.JoinRequestRowSQL("p")

// requestClosedWhere: this commit's leave applied to a join request — its
// requester withdrew it by blocking the group. Bound to the commit's key.
var requestClosedWhere = `lm.key = ? AND lm.name = 'left' AND ` + oh.JoinRequestRowSQL("p")

func departureOp(w oh.ClientWrite, req request) oh.DBOp {
	return oh.Exec(
		`INSERT INTO events (topic, seq, type, data, server_timestamp)
		 SELECT lm.topic, (SELECT next_seq FROM event_seq WHERE topic = lm.topic),
		        'participant.removed', `+departureJSON+`, (unixepoch('now') * 1000)
		 `+departureFrom+`
		 WHERE `+memberLeftWhere,
		req.UserID, w.Key(),
	)
}

func departureCopies(w oh.ClientWrite, req request) []oh.DBOp {
	home := oh.BlocksTopic(req.UserID)
	ids := map[string]string{"conversation_id": req.ConversationID, "user_id": req.UserID}
	// The conversation topic's wake, only where its event was appended: a
	// member's departure. A request's end wakes it with nothing.
	owe := w.OweToSelected(home, oh.Copy{Kind: oh.CopyWake, EventType: "participant.removed", IDs: ids},
		oh.Cond{SQL: `SELECT lm.topic AS topic ` + departureFrom + ` WHERE ` + memberLeftWhere,
			Args: []interface{}{req.UserID, w.Key()}})
	owe = append(owe, w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "participant.removed-self"}, oh.RowData{
		Topic: `'user/' || p.user_id || '/feed'`, JSON: departureJSON, IDs: departureIDs,
		From: departureFrom + ` WHERE lm.key = ? AND lm.name = 'left'`,
		Args: []interface{}{req.UserID, w.Key()},
	})...)
	// Everyone still in: the member who blocked has just left, by this commit.
	// Never another's join request still open: its requester was never
	// admitted, and is told nothing of the group (oh.ParticipantFeeds).
	others := departureFrom + `
	  JOIN conversation_participants o ON o.conversation_id = lm.ref AND o.left_at IS NULL
	   AND NOT ` + oh.JoinRequestRowSQL("o")
	owe = append(owe, w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "participant.removed"}, oh.RowData{
		Topic: `'user/' || o.user_id || '/feed'`, JSON: departureJSON, IDs: departureIDs,
		From: others + ` WHERE ` + memberLeftWhere,
		Args: []interface{}{req.UserID, w.Key()},
	})...)
	owe = append(owe, w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "participant.removed"}, oh.RowData{
		Topic: `'user/' || o.user_id || '/requests'`, JSON: departureJSON, IDs: departureIDs,
		From: others + ` WHERE ` + memberLeftWhere + ` AND o.role IN ('OWNER', 'ADMIN')
		         AND ` + oh.AcceptedMemberAsOSQL,
		Args: []interface{}{req.UserID, w.Key()},
	})...)
	// A join request's end: the group's admins' topic alone, stamped with the
	// conversation seq the leave committed at (the request's axis).
	return append(owe, w.OweJoinRequestEvent("conversation/"+req.ConversationID, "join-request.closed", ids,
		departureFrom+` WHERE `+requestClosedWhere, []interface{}{req.UserID, w.Key()})...)
}
