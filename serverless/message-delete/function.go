// message-delete — handler for the `message.delete` op.
//
// Soft-delete: sets `deleted_at` and clears encrypted_content. Senders can
// always delete; admins/owners can delete any message in groups they manage.
//
// One commit: the delete, its
// event, its record and a copy owed to the feed of every member entitled to
// the message, delivered after the commit by this run, by any later run of the
// same delete, and by fanout-sweep. The message's stored files are queued for
// a privacy erase and released in the same commit, and storage-erase is
// kicked (oramahost/deletedmessagefiles.go).
package main

import (
	"time"

	oh "anchat/serverless/oramahost"
)

type request struct {
	MessageID      string `json:"message_id"`
	ConversationID string `json:"conversation_id"`
	DeletedAt      string `json:"deleted_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.MessageID == "" || req.ConversationID == "" {
		oh.AckError("VALIDATION_FAILED", "message_id and conversation_id required", false)
		return
	}
	// The row's `deleted_at`, on the event and every copy, as sent: held to the shape the client stamps, and to a clock
	// no further ahead than a phone's runs.
	if problem := oh.StampProblem("deleted_at", req.DeletedAt, time.Now()); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Right after auth, before anything the delete itself changed: a
	// delete that landed and is sent again is answered as it was — never
	// refused because the caller is no longer an admin, or the message is
	// gone. The key names the conversation and the time, as it always has: a
	// delete of the same message sent again later, at another time, is its
	// own request, and finds the message deleted.
	w, done := oh.BeginWrite("message.delete", caller,
		oh.RequestKey(req.MessageID, req.ConversationID, req.DeletedAt), req)
	if done {
		return
	}

	var owner []struct {
		SenderID string `json:"sender_id"`
	}
	if !oh.DBQueryInto(
		`SELECT sender_id FROM messages WHERE message_id = ? AND conversation_id = ? LIMIT 1`,
		[]interface{}{req.MessageID, req.ConversationID},
		&owner,
	) || len(owner) == 0 {
		oh.AckError("NOT_FOUND", "message not found", false)
		return
	}
	if owner[0].SenderID != caller && !oh.IsAdmin(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "only the sender or an admin can delete", false)
		return
	}

	// Who is told of this, asked BEFORE anything is written: it reads only
	// membership, which this change does not move, and a failure refuses the
	// whole change retryably.
	accepted, ok := oh.AcceptedMembers(req.ConversationID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read who is told of this delete", true)
		return
	}
	members := make([]string, 0, len(accepted))
	for _, uid := range accepted {
		members = append(members, "user/"+uid+"/feed")
	}

	// message.deleted carries only ids + deleted_at + server_seq — the handler
	// uses messageRepo.deleteFromSync, which needs (message_id, deleted_at,
	// seq). Every value but the seq is the request's own, and `deleted_at` is
	// the one the row gets: one time, on the row, the event and every copy.
	topic := "conversation/" + req.ConversationID
	deletion := map[string]interface{}{
		"message_id":       req.MessageID,
		"conversation_id":  req.ConversationID,
		"deleted_at":       req.DeletedAt,
		"server_timestamp": oh.NowMillis(),
	}
	ids := map[string]string{
		"message_id":      req.MessageID,
		"conversation_id": req.ConversationID,
	}

	// ONE COMMIT: the delete, its unpin, its event, its record and its copies.
	// A MESSAGE IS DELETED ONCE: the sender and an admin each send their own
	// delete, under their own key, and the first to land is the message's.
	// Guarded on the message not being deleted yet, read once when the commit
	// starts: a delete that finds it deleted writes nothing — never a second
	// deleted_at over the first, at a later seq every device would take — and
	// is answered done, since the message is gone either way. That answer
	// carries no seq: this write allocated none, and the seq of the delete that
	// took the message is that delete's own.
	applied := w.Applied()
	// The right to delete, judged in the commit: the
	// message is the caller's, or the caller is an accepted, current OWNER or
	// ADMIN of the conversation that governs it. An admin demoted since the
	// read above deletes nothing of anyone else's.
	admin := oh.AdminStands(req.ConversationID, caller)
	right := oh.Cond{SQL: `(EXISTS (SELECT 1 FROM messages
	                         WHERE message_id = ? AND conversation_id = ? AND sender_id = ?)
	                        OR ` + admin.SQL + `)`,
		Args: append([]interface{}{req.MessageID, req.ConversationID, caller}, admin.Args...)}
	w.Commit(oh.Write{
		Home:  topic,
		Guard: oh.AndCond(right, oh.Cond{SQL: notDeleted, Args: []interface{}{req.MessageID, req.ConversationID}}),
		Change: append([]oh.DBOp{
			oh.Exec(
				`UPDATE messages
				 SET deleted_at = ?, encrypted_content = '',
				     server_seq = `+oh.SeqRefSQL()+`, server_timestamp = (unixepoch('now') * 1000)
				 WHERE message_id = ? AND conversation_id = ? AND `+applied.SQL,
				append([]interface{}{req.DeletedAt, topic, req.MessageID, req.ConversationID}, applied.Args...)...,
			),
			// The body leaves the events log too: the message's own
			// events on its conversation's topic become tombstones, so a member
			// who joins later and reads the topic from the start is never handed
			// what was deleted (oramahost/messageeventerase.go).
			oh.EraseMessageEventsOp(req.DeletedAt,
				oh.Cond{SQL: `topic = ? AND seq >= ` + oh.MessageEventsFromSQL(`?`) + ` AND ` + applied.SQL,
					Args: append([]interface{}{topic, req.MessageID}, applied.Args...)},
				oh.Cond{SQL: `json_extract(data, '$.message_id') = ?`, Args: []interface{}{req.MessageID}}),
			// Deleting a message cascades to unpin it (a pinned banner
			// must not point at a deleted message). Server-side cleanup so a
			// device that syncs later never re-materializes a pin for a gone
			// message; live receivers drop the local pin via the
			// message.deleted apply handler (applyMessageDeleted).
			oh.Exec(
				`DELETE FROM message_pins WHERE conversation_id = ? AND message_id = ? AND `+applied.SQL,
				append([]interface{}{req.ConversationID, req.MessageID}, applied.Args...)...,
			),
		},
			// Its files leave the storage network with it (oramahost/deletedmessagefiles.go).
			// MUTATION: not queued — the file stays on the network after the delete.
			oh.DeletedMessageFilesOps(`?`, []interface{}{req.MessageID}, applied)...),
		Event: w.Event(topic, "message.deleted", deletion, ids, oh.StampServerSeq),
		// Feed copies: a member subscribes to conversation/<id> only
		// while the chat is open, but to their feed always, and the feed is
		// caught up at login — a deletion only on the conversation topic came
		// back on their next login. Each copy carries the conversation's seq as
		// the message's version (the client's canonicalSeq). To every
		// accepted member. Owed in the commit, so a crash after it loses none.
		Owe: append(w.OweTo(topic, oh.Copy{
			Kind: oh.CopyEvent, EventType: "message.deleted", Data: deletion, IDs: ids, Stamp: oh.StampServerSeq,
		}, members),
			// storage-erase started at once for the files queued above.
			w.OweTo("", oh.NewEraseKickCopy(), []string{oh.EraseKickTopic})...),
	}, oh.Done(map[string]interface{}{
		"message_id": req.MessageID,
		"deleted_at": req.DeletedAt,
	}), oh.RefuseUnless(right, "AUTH_FORBIDDEN", reasonNotSenderOrAdmin, oh.Done(map[string]interface{}{
		"message_id":      req.MessageID,
		"already_deleted": true,
	})))
}

// reasonNotSenderOrAdmin: the caller lost the right to delete this message
// between the early read and the commit — refused for good.
const reasonNotSenderOrAdmin = "not_sender_or_admin"

// notDeleted is the delete's guard: the message stands, not deleted yet.
// Args: the message and its conversation.
const notDeleted = `EXISTS (SELECT 1 FROM messages
                     WHERE message_id = ? AND conversation_id = ? AND deleted_at IS NULL)`
