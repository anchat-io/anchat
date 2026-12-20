// message-delete-bulk — handler for the `message.delete-bulk` op.
//
// Deletes a batch of messages in one conversation. Every row gets the same
// server_seq (single transaction, single conversation).
//
// One commit: the deletion, its
// event, its record and one copy owed to each member's feed naming that
// member's own messages among those deleted — delivered after the commit by
// this run, by any later run of the same request, and by fanout-sweep. A retry
// no longer re-reads the logged event to tell the members again. The deleted
// messages' stored files are queued for a privacy erase and released in the
// same commit, and storage-erase is kicked (oramahost/deletedmessagefiles.go).
//
// Eligibility mirrors message-delete exactly: the sender can always delete
// their own, and an OWNER/ADMIN can delete anyone's in a group they manage.
// This used to be caller-only — the SELECT filtered on `sender_id = caller`
// with no admin branch — so an admin selecting a member's messages got
// NOT_FOUND (or a partial delete) even though the client, the single-delete
// function, and the product rule all allow it. Moderating a group one message
// at a time was the only thing that worked.
//
// `oh.IsAdmin` is role-based (OWNER/ADMIN rows in conversation_participants,
// resolving through a room's parent group). A DM's delete never reaches the
// server: it is a deposit between the two.
package main

import (
	"encoding/json"
	"sort"
	"time"

	oh "anchat/serverless/oramahost"
)

type request struct {
	RequestID      string   `json:"request_id"` // idempotency anchor
	ConversationID string   `json:"conversation_id"`
	MessageIDs     []string `json:"message_ids"`
	DeletedAt      string   `json:"deleted_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.RequestID == "" || req.ConversationID == "" || len(req.MessageIDs) == 0 {
		oh.AckError("VALIDATION_FAILED", "request_id, conversation_id, and message_ids required", false)
		return
	}
	if len(req.MessageIDs) > 200 {
		oh.AckError("VALIDATION_FAILED", "max 200 messages per bulk delete", false)
		return
	}
	// Every row's `deleted_at` and the event's, as sent.
	if problem := oh.StampProblem("deleted_at", req.DeletedAt, time.Now()); problem != "" {
		oh.AckError("VALIDATION_FAILED", problem, false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	// Right after auth, before anything the deletion itself changed:
	// the eligibility read below skips messages already deleted, so a retry of
	// a deletion that landed would find none and be refused NOT_FOUND — it is
	// answered as it was instead. The key names the conversation and every
	// message, as it always has, in an order of their own: one request, one
	// key, whatever order the ids are listed in.
	sortedIDs := append([]string(nil), req.MessageIDs...)
	sort.Strings(sortedIDs)
	key := oh.RequestKey(append([]string{req.RequestID, req.ConversationID}, sortedIDs...)...)
	w, done := oh.BeginWrite("message.delete-bulk", caller, key, request{
		RequestID: req.RequestID, ConversationID: req.ConversationID, MessageIDs: sortedIDs, DeletedAt: req.DeletedAt,
	})
	if done {
		return
	}

	// Filter to the messages the caller is actually allowed to delete, in the
	// requested conversation. An admin moderates the whole conversation; anyone
	// else is limited to their own messages.
	//
	// The answer reports what was deleted AND, separately, what was already
	// gone. The client hides messages optimistically and restores whatever the
	// server did not confirm, so it needs those two outcomes distinguished: a
	// message REFUSED (the caller lacks the right) must come back, while a
	// message that somebody else already deleted must stay hidden. Reporting
	// only `deleted` makes them indistinguishable, and the client then
	// resurrects a message that is gone for everybody else. Observed in
	// practice with several devices in one group, where one device's selection
	// routinely contains a message another device has just removed.
	//
	// Requested messages already deleted are read by anyone's hand: who
	// removed it is irrelevant, and a caller who cannot delete a message can
	// still be told that it no longer exists. Neither read is taken for "none"
	// when it failed: "none eligible" refuses the request for good, and "none
	// gone" makes the client restore messages that are gone.
	requested, _ := json.Marshal(sortedIDs)
	admin := 0
	if oh.IsAdmin(req.ConversationID, caller) {
		admin = 1
	}
	reads, err := oh.DBQueryBatch([]oh.DBOp{
		oh.Query(
			`SELECT message_id FROM messages
			 WHERE conversation_id = ? AND deleted_at IS NULL
			   AND message_id IN (SELECT value FROM json_each(?))
			   AND (? = 1 OR sender_id = ?)
			 ORDER BY message_id`,
			req.ConversationID, string(requested), admin, caller,
		),
		oh.Query(
			`SELECT message_id FROM messages
			 WHERE conversation_id = ? AND deleted_at IS NOT NULL
			   AND message_id IN (SELECT value FROM json_each(?))
			 ORDER BY message_id`,
			req.ConversationID, string(requested),
		),
	})
	if err != nil || len(reads.Results) != 2 || reads.Results[0].Error != "" || reads.Results[1].Error != "" {
		oh.AckError("STORAGE_ERROR", "could not read which of these messages may be deleted", true)
		return
	}
	owned := idsOf(reads.Results[0].Rows)
	alreadyDeleted := idsOf(reads.Results[1].Rows)
	if len(owned) == 0 {
		oh.AckError("NOT_FOUND", "no eligible messages found", false)
		return
	}

	// Who is told of this, asked BEFORE anything is written: it reads only
	// membership, which this change does not move, and a failure refuses the
	// whole change retryably. Each accepted member is told of every message
	// deleted (a public group promises its whole history to all of them): the
	// copy statement below reads a list per member, so each gets the one list.
	accepted, ok := oh.AcceptedMembers(req.ConversationID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read who is told of this deletion", true)
		return
	}
	entitled := make(map[string][]string, len(accepted))
	for _, uid := range accepted {
		entitled[uid] = owned
	}
	ownedJSON, _ := json.Marshal(owned)
	entitledJSON, _ := json.Marshal(entitled)

	// ONE COMMIT: the deletion, its unpins (a pinned banner
	// must not point at a deleted message), its event, its record and the
	// copies it owes each member's feed. A MESSAGE IS DELETED ONCE (as in
	// message-delete): the write applies only to messages not deleted yet, and
	// the deletion is guarded on one of them still standing, read once when the
	// commit starts. A deletion that finds every message gone writes nothing,
	// announces nothing, and is answered done: gone, so the client leaves them
	// hidden.
	//
	// The messages the deletion announces are the rows this commit stamped with
	// its seq — not the ones read above: one deleted by someone else in between
	// is that deletion's, never announced again at this seq with this time.
	topic := "conversation/" + req.ConversationID
	applied := w.Applied()
	ids := map[string]string{"conversation_id": req.ConversationID}
	now := oh.NowMillis()
	w.Commit(oh.Write{
		Home: topic,
		Guard: oh.Cond{SQL: `EXISTS (SELECT 1 FROM messages WHERE conversation_id = ? AND deleted_at IS NULL
		                      AND message_id IN (SELECT value FROM json_each(?)))`,
			Args: []interface{}{req.ConversationID, string(ownedJSON)}},
		Change: append([]oh.DBOp{
			oh.Exec(
				`UPDATE messages
				 SET deleted_at = ?, encrypted_content = '',
				     server_seq = `+oh.SeqRefSQL()+`, server_timestamp = (unixepoch('now') * 1000)
				 WHERE conversation_id = ? AND deleted_at IS NULL
				   AND message_id IN (SELECT value FROM json_each(?)) AND `+applied.SQL,
				append([]interface{}{req.DeletedAt, topic, req.ConversationID, string(ownedJSON)}, applied.Args...)...,
			),
			// The bodies leave the events log too: each message's own
			// events on the conversation's topic become tombstones. One deleted
			// by someone else in between was erased by that delete, and keeps
			// its time (oramahost/messageeventerase.go).
			oh.EraseMessageEventsOp(req.DeletedAt,
				oh.Cond{SQL: `topic = ? AND seq >= ` + oh.MessageEventsFromSQL(`SELECT value FROM json_each(?)`) +
					` AND ` + applied.SQL,
					Args: append([]interface{}{topic, string(ownedJSON)}, applied.Args...)},
				oh.Cond{SQL: `json_extract(data, '$.message_id') IN (SELECT value FROM json_each(?))`,
					Args: []interface{}{string(ownedJSON)}}),
			oh.Exec(
				`DELETE FROM message_pins
				 WHERE conversation_id = ? AND message_id IN (SELECT value FROM json_each(?)) AND `+applied.SQL,
				append([]interface{}{req.ConversationID, string(ownedJSON)}, applied.Args...)...,
			),
		},
			// Their files leave the storage network with them, as a single delete's
			// (oramahost/deletedmessagefiles.go). Only the messages this commit stamped:
			// one deleted by someone else in between had its files taken by that delete.
			// MUTATION: not queued — the files stay on the network after the delete.
			oh.DeletedMessageFilesOps(
				`SELECT message_id FROM messages WHERE conversation_id = ? AND server_seq = `+oh.SeqRefSQL()+`
				   AND message_id IN (SELECT value FROM json_each(?))`,
				[]interface{}{req.ConversationID, topic, string(ownedJSON)}, applied)...),
		// The wake carries ids, so the client takes it for a wake and pulls
		// the event (SyncEngine.isWakeUpShape): a wake with none was applied as
		// the row itself, its `message_ids` undefined, and the deletion lost
		// for good while the cursor moved past it.
		Event: w.EventFrom(topic, "messages.deleted", deletionJSON("d"),
			`FROM (SELECT ? AS conversation_id, ? AS deleted_at,
			              `+stampedIDs("?", "?", "(SELECT value FROM json_each(?))")+` AS message_ids) d`,
			[]interface{}{req.ConversationID, req.DeletedAt, req.ConversationID, string(ownedJSON), topic},
			ids, oh.StampServerSeq),
		// Feed copies: a member logged out, or with the chat closed,
		// at delete time catches the deletion up from their feed — each told
		// of their own messages among those this commit deleted, one copy a
		// member, built in one statement. A member none of whose messages
		// this commit deleted is owed nothing.
		Owe: append(w.OweRows(topic, oh.Copy{Kind: oh.CopyEvent, EventType: "messages.deleted", IDs: ids, Stamp: oh.StampServerSeq},
			oh.RowData{
				Topic: `'user/' || e.key || '/feed'`,
				JSON: `json_object('conversation_id', k.conversation_id,
				                   'message_ids', ` + stampedIDs("k.conversation_id", "k.topic", "(SELECT value FROM json_each(e.value))") + `,
				                   'deleted_at', k.deleted_at, 'server_timestamp', (unixepoch('now') * 1000))`,
				From: `FROM json_each(?) e
				       JOIN (SELECT ? AS conversation_id, ? AS deleted_at, ? AS topic) k
				       WHERE json_array_length(` + stampedIDs("k.conversation_id", "k.topic", "(SELECT value FROM json_each(e.value))") + `) > 0`,
				Args: []interface{}{string(entitledJSON), req.ConversationID, req.DeletedAt, topic},
			}),
			// storage-erase started at once for the files queued above.
			w.OweTo("", oh.NewEraseKickCopy(), []string{oh.EraseKickTopic})...),
	}, oh.Done(map[string]interface{}{
		"deleted": owned,
		// Requested ids that were already gone. The client leaves these hidden;
		// only ids in NEITHER list were refused and must be restored.
		"already_deleted":  alreadyDeleted,
		"server_timestamp": now,
	}), oh.Done(map[string]interface{}{
		// Every message was deleted by someone else before this commit.
		"deleted":          []string{},
		"already_deleted":  append(append([]string{}, alreadyDeleted...), owned...),
		"server_timestamp": now,
	}))
}

func idsOf(rows []map[string]interface{}) []string {
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		if id, isText := r["message_id"].(string); isText {
			out = append(out, id)
		}
	}
	return out
}
