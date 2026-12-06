// conversation-delete — handler for `conversation.delete`.
//
// Groups only: the owner deletes the conversation itself; everyone else
// leaves with participant.remove. A DM has no server row: deleting
// one is `dm.close` through the peer's door, and never reaches
// this function.
//
// The delete, its event, every member's copy and the write's record are ONE
// commit.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	ConversationID string `json:"conversation_id"`
	UserID         string `json:"user_id"`
	DeletedAt      string `json:"deleted_at"`
	// The outbox row's key (OutboxFlusher), `<conversation>:delete`: one per
	// conversation for the account, whichever of its devices sends it.
	Nonce string `json:"nonce"`
}

// deleteRequest is what tells one delete from another under its key: the
// conversation and whose delete it is — never the instant. A delete is final,
// and its key is the account's for that conversation, so a second device's
// delete, or the reconcile's (reconcileConversations, which stamps it with the
// instant it has), is the same request with another clock: answered as the
// delete made, never CONFLICT `request_key_reused` for a conversation that is
// gone either way.
type deleteRequest struct {
	ConversationID string `json:"conversation_id"`
	UserID         string `json:"user_id"`
	Nonce          string `json:"nonce"`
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
	if req.DeletedAt == "" {
		oh.AckError("VALIDATION_FAILED", "deleted_at required", false)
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

	// Right after auth, before every gate: a delete this caller made
	// and sends again is answered as it was — never NOT_FOUND because the
	// conversation it deleted is gone. The key is the client's nonce; it used
	// to be spelled from the conversation and the user, which the nonce the
	// client sends (`<conversation>:delete`, the caller's own record) names the
	// same way.
	w, done := oh.BeginWrite("conversation.delete", caller, req.Nonce,
		deleteRequest{ConversationID: req.ConversationID, UserID: req.UserID, Nonce: req.Nonce})
	if done {
		return
	}

	var rows []struct {
		Type      string `json:"conversation_type"`
		CreatedBy string `json:"created_by"`
	}
	if !oh.DBQueryInto(
		`SELECT conversation_type, created_by FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{req.ConversationID}, &rows,
	) {
		oh.AckError("STORAGE_ERROR", "could not read the conversation", true)
		return
	}
	if len(rows) == 0 {
		oh.AckError("NOT_FOUND", "conversation not found", false)
		return
	}

	// WHO MAY DELETE. A group is deleted only by its owner; anyone else leaves it
	// with participant.remove, which every client path uses. This used to let any
	// caller through — a non-member included, and a public group's id is served
	// to anyone by its slug — and fan `conversation.deleted` to every member,
	// which every client reads as the owner's delete and ERASES the group from
	// the device.
	if rows[0].Type != "GROUP" {
		// A room (CHANNEL) is deleted with room.delete and left with its group.
		// Let through, a member's delete of one fanned `conversation.deleted` to
		// the whole room while the server changed nothing — every other device
		// then marked the sender left of a room they were still in.
		oh.AckError("VALIDATION_FAILED", "only a group is deleted with conversation.delete", false)
		return
	}
	if rows[0].CreatedBy != caller {
		oh.AckError("AUTH_FORBIDDEN", "only the group's owner deletes it; members leave with participant.remove", false)
		return
	}

	// ALL participants, pending invitees included, NOT just ACCEPTED. Read
	// BEFORE the commit, which empties the audience: every member leaves in
	// it, and the feed copy is the only one a member removed by the delete can
	// read (GroupAudienceFor). Never a group's join requester: told nothing of
	// the group, it hears only that its request is over (below).
	audience, ok := oh.GroupAudienceFor(req.ConversationID, caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the conversation's members", true)
		return
	}

	// Only the owner reaches here (refused above otherwise): a global delete,
	// cascading to its rooms by statements over the rooms as the
	// commit finds them. The writes are oramahost.ConversationDeleteOps, shared
	// with a vanishing owner's groups.
	//
	// GUARDED on what the gate above read, read once as the commit starts: a
	// group still the caller's (a hand-over landing between the gate and the
	// commit made it another's, and the delete would erase the new owner's
	// group). A delete over a delete applies
	// again harmlessly: every member left already, the slug is free, the rooms
	// are gone.
	//
	// The copies are not stamped with the conversation seq, as they never
	// were: a delete is final on every axis, and receivers read the envelope.
	home := audience.ConvTopic
	data := map[string]interface{}{
		"conversation_id":  req.ConversationID,
		"user_id":          caller,
		"deleted_at":       req.DeletedAt,
		"server_timestamp": oh.NowMillis(),
	}
	ids := map[string]string{"conversation_id": req.ConversationID, "user_id": caller}
	answer := oh.Done(map[string]interface{}{
		"conversation_id": req.ConversationID,
		"deleted_at":      req.DeletedAt,
	})
	owe := w.OweTo(home, audience.FeedCopy("conversation.deleted", data, ids, false), audience.FeedTopics)
	// The group's public avatar stays pinned and fetchable for good unless
	// the delete releases it: the job a replaced avatar owes
	// (conversation-update), owed in this commit. It names the group,
	// never a file; when it runs it releases what the group claimed, and
	// not a file another group shows or an attachment holds (a deleted
	// group shows nothing: ownerShowsSQL, avatarInUseSQL). Unconditional on
	// what the avatar columns read above: one set before the commit is
	// released too.
	owe = append(owe, w.OweRelease(oh.AvatarOwnerOfConversation(req.ConversationID))...)
	// Each join request the delete closed ends on its requester's own feed
	// as a withdrawal does, and that is all the requester hears:
	// not that the group was deleted, nor by whom.
	owe = append(owe, w.OweRequestEndsOfDelete(req.ConversationID, req.DeletedAt)...)
	w.Commit(oh.Write{
		Home: home,
		Guard: oh.Cond{
			SQL:  `EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND created_by = ?)`,
			Args: []interface{}{req.ConversationID, caller},
		},
		Change: oh.ConversationDeleteOps(req.ConversationID, req.DeletedAt, w.Applied()),
		Event:  w.Event(home, "conversation.deleted", data, ids, 0),
		Owe:    owe,
	}, answer, oh.Refused("AUTH_FORBIDDEN", "not_owner"))
}
