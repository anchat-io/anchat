// message-request-accept — handler for `message-request.accept`.
// Caller accepts an invitation to a group: flips their
// participant.acceptance_status from PENDING → ACCEPTED. (A DM request never
// reaches the server: it and its accept are deposits.)
//
// One commit: the accept, the
// conversation out of PENDING_ACCEPTANCE, the member in every room of a group,
// its event on the conversation topic, the copies owed to every member's feed
// and request inbox and the conversation as it stands to the acceptor, and the
// write's record. Nothing in it grows with the group: the copies are owed rows
// one statement selects, delivered after the commit in bounded chunks — the
// accept used to allocate two seqs and append two events per member inside its
// commit.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	UserID         string `json:"user_id"`
	Nonce          string `json:"nonce"`
	AcceptedAt     string `json:"accepted_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.ConversationID == "" || req.UserID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id and user_id required", false)
		return
	}
	if req.AcceptedAt == "" {
		oh.AckError("VALIDATION_FAILED", "accepted_at required", false)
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

	// Right after auth, before the gates the accept itself changes:
	// an accept that landed and is sent again finds the row ACCEPTED, and was
	// refused CONFLICT. It is answered from its record instead. The key names
	// the conversation and the user beside the nonce, as it always has.
	w, done := oh.BeginWrite("message-request.accept", caller,
		oh.RequestKey(req.ConversationID, "mreq-accept", req.UserID, req.Nonce), req)
	if done {
		return
	}

	// One round trip for the gates' reads.
	const (
		readIdxCaller = 0
		readIdxConv   = 1
	)
	readResult, err := oh.DBQueryBatch([]oh.DBOp{
		// The caller's OWN participant row — for the authorization gate below
		// (a genuine invitation, or a self-initiated join request that only an
		// admin may approve?).
		oh.Query(
			`SELECT acceptance_status, requested_by, invited_by
			 FROM conversation_participants
			 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
			 LIMIT 1`,
			req.ConversationID, req.UserID,
		),
		// The conversation's creator: a group's member cap is its plan.
		oh.Query(`SELECT created_by FROM conversations WHERE conversation_id = ? LIMIT 1`, req.ConversationID),
	})
	if err != nil {
		oh.AckDBError("pre-batch reads failed", err)
		return
	}

	// === SECURITY GATE ====================================================
	// `message-request.accept` self-accepts the caller's PENDING row. That is
	// only legitimate for a GENUINE INVITATION the caller received:
	//   - group invitation:     invited_by = inviter, requested_by NULL
	// A SELF-INITIATED join request (join-request-create) sets
	// requested_by = caller. Such a request MUST be approved by a group
	// OWNER/ADMIN via `join-request-approve` — the requester may NOT
	// self-approve into the group (reported security hole).
	// Read here to answer each case apart; the commit's guard holds the same
	// condition, so a row that changed since is refused there too.
	callerRows := readResult.Results[readIdxCaller].Rows
	if len(callerRows) == 0 {
		oh.AckError("NOT_FOUND", "no pending request to accept", false)
		return
	}
	if status, _ := callerRows[0]["acceptance_status"].(string); status != "PENDING" {
		oh.AckError("CONFLICT", "request is not pending", false)
		return
	}
	if rb, ok := callerRows[0]["requested_by"].(string); ok && rb != "" {
		oh.AckError("AUTH_FORBIDDEN", "join requests must be approved by a group admin", false)
		return
	}
	convRows := readResult.Results[readIdxConv].Rows
	if len(convRows) != 1 {
		oh.AckError("NOT_FOUND", "conversation not found", false)
		return
	}
	creator, _ := convRows[0]["created_by"].(string)
	creatorTier, err := oh.ResolveTier(creator)
	if err != nil {
		oh.AckTierReadFailed(err)
		return
	}

	home := "conversation/" + req.ConversationID
	accept := oh.AcceptRequest(w, req.ConversationID, req.UserID, req.AcceptedAt)
	// A newly ACCEPTED group member in every room of the group, in this commit
	// (rooms.go): room set == the group's ACCEPTED set.
	rooms := oh.MirrorIntoRooms(w, req.ConversationID, req.UserID, req.AcceptedAt)
	change := append(accept.Change, rooms.Change...)
	owe := append(accept.Owe, rooms.Owe...)

	// The gate above, held in the commit: the caller's current row still a
	// PENDING invitation, never their own join request. Its miss used to go
	// unchecked — an accept that matched nothing was announced as one.
	pending := oh.Cond{SQL: `EXISTS (SELECT 1 FROM conversation_participants
		                 WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
		                   AND acceptance_status = 'PENDING' AND requested_by IS NULL)`,
		Args: []interface{}{req.ConversationID, req.UserID}}
	// And, read as the commit starts: a seat free in a group
	// under its creator's plan — invitations take no seat, so the cap is held
	// where one is taken; a Free group filled past five by inviting four at a
	// time and accepting them all. And a seat under the group's own ceiling
	// (a public group: 1024). Each refused by its own name. (The block between
	// a DM's two this guard held left with the server's DMs: a
	// person's block is the blocker's own record.)
	seat := oh.SeatsOf(req.ConversationID, creatorTier, oh.OneSeat())
	w.Commit(oh.Write{
		Home:   home,
		Guard:  oh.AndCond(seat.Cond(), pending),
		Marks:  rooms.Marks,
		Change: change,
		Event:  accept.Event,
		Owe:    owe,
	}, oh.Done(nil), seat.RefusalUnless(oh.Refused("CONFLICT", "not_pending")))
}
