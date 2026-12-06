// join-request-reject — handler for `join-request.reject`.
// Admin/owner rejects a join request: the requester's row is DECLINED and
// left.
//
// One commit: the decline, its
// event on the group's ADMINS' topic, the copy owed to the requester's request
// inbox, and the write's record. A reject sent again is answered from its
// record; it never declines a NEW request the same person made since.
//
// A REQUEST IS ADMINS-ONLY DATA: the decline never rides the
// conversation's topic, which every member syncs. The commit allocates the
// conversation's seq all the same — the row's version is on that axis — and
// appends no event there.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID  string `json:"conversation_id"`
	ParticipantID   string `json:"participant_id"`
	RequesterUserID string `json:"requester_user_id"`
	Nonce           string `json:"nonce"`
	RejectedAt      string `json:"rejected_at"`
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
	if req.RejectedAt == "" {
		oh.AckError("VALIDATION_FAILED", "rejected_at required", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Right after auth, before the admin gate: a reject this caller
	// made and sends again is answered as done — never refused because they are
	// no admin any more.
	//
	// The key names the group and the requester beside the nonce: a nonce alone could be sent again naming another group or
	// another person, and be answered as the first reject.
	w, done := oh.BeginWrite("join-request.reject", caller,
		oh.RequestKey(req.ParticipantID, "reject", req.Nonce, req.ConversationID, req.RequesterUserID), req)
	if done {
		return
	}
	if !oh.IsAdmin(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "only OWNER or ADMIN can reject", false)
		return
	}

	// Keyed on (conversation_id, user_id) — the canonical participant identity —
	// NOT participant_id, which diverges across devices (see
	// join-request-approve).
	//
	// ONLY A REQUEST STILL PENDING, AND CURRENT, IS DECLINED: the guard, read
	// once into the record before anything changes. Unguarded, a reject landing
	// after an approval (two admins, a delayed outbox) declined an ACCEPTED
	// member and took them out of the group, leaving them in its rooms; one landing after the requester withdrew declined a row
	// that had left. A refused reject writes its record and nothing else, and is
	// answered CONFLICT on every run: the request was already answered, and the
	// client converges on the server's membership.
	//
	// No privacy exceptions to end here: only an accepted member can
	// hold one.
	home := "conversation/" + req.ConversationID
	applied := w.Applied()
	ids := map[string]string{
		"conversation_id": req.ConversationID,
		"participant_id":  req.ParticipantID,
	}
	// The participant row as the decline wrote it — DECLINED and left_at with
	// it — so a receiver's upsert learns both. Its server_seq is the
	// conversation's, whichever topic delivers it (#6/#14).
	rejected := oh.ParticipantJSON("p")
	const theRow = `FROM conversation_participants p WHERE p.conversation_id = ? AND p.user_id = ?`
	row := []interface{}{req.ConversationID, req.RequesterUserID}

	owe := w.OweRows(home, oh.Copy{Kind: oh.CopyEvent, EventType: "join-request.rejected-self", IDs: ids,
		Stamp: oh.StampServerSeq}, oh.RowData{
		Topic: `'user/' || p.user_id || '/requests'`, JSON: rejected, From: theRow, Args: row,
	})
	// Every owner and admin, on the group's admins' topic: the ones of this
	// moment and any promoted later, who replays it (#7).
	owe = append(owe, w.OweJoinRequestEvent(home, "join-request.rejected", ids, theRow, row)...)

	pending := oh.Cond{SQL: `EXISTS (SELECT 1 FROM conversation_participants
		                 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
		                   AND acceptance_status = 'PENDING')`,
		Args: []interface{}{req.ConversationID, req.RequesterUserID}}
	// And the caller still an owner or admin as the commit starts: the read above names the refusal; a demotion landing after it
	// declines nobody, refused by name.
	w.Commit(oh.Write{
		Home:  home,
		Guard: oh.AndCond(oh.AdminStands(req.ConversationID, caller), pending),
		// The row records the seq the decline is announced at.
		Change: []oh.DBOp{oh.Exec(
			`UPDATE conversation_participants
			 SET acceptance_status = 'DECLINED', left_at = ?, server_seq = `+oh.RowSeqSQL()+`
			 WHERE conversation_id = ? AND user_id = ? AND `+applied.SQL,
			append([]interface{}{req.RejectedAt, home, req.ConversationID, req.RequesterUserID}, applied.Args...)...,
		)},
		Owe: owe,
	}, oh.Done(nil), oh.AdminRefusal(req.ConversationID, caller, oh.Refused("CONFLICT", "not_pending")))
}
