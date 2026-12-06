// participant-seen-cursor — handler for `participant.seen-cursor`.
//
// Persists the caller's PRIVATE "seen" watermarks for a conversation —
// last_seen_reaction_at and/or last_seen_mention_at — to the server AND fans a
// `participant.seen-cursor.advanced` event out on the caller's OWN FEED
// (`user/<uid>/feed`) so the caller's OTHER devices mirror the advance live
// (cross-device seen-state). Without the fan-out, a device that marks
// reactions/mentions seen would leave every other device of the same account
// showing them as unread until a full re-backfill — the "unread on one device,
// clear on the other" divergence.
//
// Delivered on the FEED, NOT the conversation topic: the seen-cursor is PRIVATE
// (peers never render it), and the client subscribes to a `conversation/<id>`
// topic only while that chat is OPEN — a device on the chats LIST would never
// receive a conversation-topic advance, so its list badge stayed stale. The feed
// is an always-subscribed idle topic, and peers are not on this user's feed, so
// the private cursor reaches every device of the account and leaks to no one.
//
// Advance-only: a stale/out-of-order push can never rewind the cursor
// (ISO-8601 timestamps compare lexicographically). An advance that moves
// neither watermark — another device of the account got there first — is its
// guard refusing: answered done (`advanced: false`), with no seq and no event,
// since the device that moved the cursor announced it already.
//
// Wire: { conversation_id, last_seen_reaction_at?, last_seen_mention_at? } →
// { advanced: true, server_seq }, or { advanced: false }.
package main

import oh "anchat/serverless/oramahost"

type request struct {
	ConversationID     string `json:"conversation_id"`
	LastSeenReactionAt string `json:"last_seen_reaction_at,omitempty"`
	LastSeenMentionAt  string `json:"last_seen_mention_at,omitempty"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if req.ConversationID == "" {
		oh.AckError("VALIDATION_FAILED", "conversation_id required", false)
		return
	}
	if req.LastSeenReactionAt == "" && req.LastSeenMentionAt == "" {
		oh.AckError("VALIDATION_FAILED", "no cursor provided", false)
		return
	}

	// The request's key is the cursor values themselves, as it always was —
	// the conversation and both watermarks, joined injectively: advancing to
	// the same watermark is the same request, whichever outbox row sends it
	// (the client keys its rows on the same values). Never empty: the
	// conversation and one watermark are required above.
	//
	// Right after auth, before the membership gate: an advance that
	// landed and is sent again is answered as it was, never refused because
	// the caller has left since.
	//
	// A dedup record may suppress duplicate SIDE-EFFECTS (events, fan-out); it
	// must never suppress the CONVERGENT state write, or the record becomes a
	// source of permanent divergence — a key recorded by an invocation whose
	// effect was never applied blocks the write FOREVER. Measured on testnet: a
	// conversation with an empty last_seen_reaction_at but a burned seen-key,
	// i.e. the advance was acked and never stored. The record commits with the
	// watermark write, so a record found is a write that committed.
	key := oh.RequestKey(req.ConversationID, "seen", req.LastSeenReactionAt, req.LastSeenMentionAt)
	w, done := oh.BeginWrite("participant.seen-cursor", caller, key, req)
	if done {
		return
	}
	// Only a participant owns a seen-cursor in this conversation.
	if !oh.IsParticipant(req.ConversationID, caller) {
		oh.AckError("AUTH_FORBIDDEN", "not a participant", false)
		return
	}

	// Fan out on the caller's OWN FEED, NOT the conversation topic. The seen-cursor
	// is PRIVATE per-user state, and — critically — the client subscribes to a
	// `conversation/<id>` topic ONLY while that chat is OPEN (useChatSubscriptions
	// subscribes on mount / unsubscribes on unmount). A device sitting on the chats
	// LIST is therefore NOT subscribed to the conversation topic and would never
	// receive the advance → its list badge stayed until the chat was opened (the
	// "clears inside the chat but not on the chats screen of the other device"
	// report). `user/<uid>/feed` is an idle topic subscribed for the whole session,
	// so every device of the account receives it immediately. Peers aren't on this
	// user's feed → the private cursor never leaks (no per-peer no-op needed).
	home := "user/" + caller + "/feed"

	eventData := map[string]interface{}{
		"conversation_id":  req.ConversationID,
		"user_id":          caller,
		"server_timestamp": oh.NowMillis(),
	}
	ids := map[string]string{
		"conversation_id": req.ConversationID,
		"user_id":         caller,
	}
	if req.LastSeenReactionAt != "" {
		eventData["last_seen_reaction_at"] = req.LastSeenReactionAt
		ids["last_seen_reaction_at"] = req.LastSeenReactionAt
	}
	if req.LastSeenMentionAt != "" {
		eventData["last_seen_mention_at"] = req.LastSeenMentionAt
		ids["last_seen_mention_at"] = req.LastSeenMentionAt
	}

	// The advance-only watermark writes. Each column advances purely on its
	// own ISO-8601 value, and only where the guard held — the guard being that
	// one of them advances at all, read once when the commit starts. The seen
	// columns are NOT gated on server_seq, so the participant row's server_seq
	// is deliberately left untouched — no interaction with the read-cursor /
	// acceptance LWW that DOES key on server_seq.
	applied := w.Applied()
	change := []oh.DBOp{}
	if req.LastSeenReactionAt != "" {
		change = append(change, oh.Exec(
			`UPDATE conversation_participants
			 SET last_seen_reaction_at = ?
			 WHERE conversation_id = ? AND user_id = ?
			   AND (last_seen_reaction_at IS NULL OR last_seen_reaction_at < ?)
			   AND `+applied.SQL,
			append([]interface{}{req.LastSeenReactionAt, req.ConversationID, caller, req.LastSeenReactionAt},
				applied.Args...)...,
		))
	}
	if req.LastSeenMentionAt != "" {
		change = append(change, oh.Exec(
			`UPDATE conversation_participants
			 SET last_seen_mention_at = ?
			 WHERE conversation_id = ? AND user_id = ?
			   AND (last_seen_mention_at IS NULL OR last_seen_mention_at < ?)
			   AND `+applied.SQL,
			append([]interface{}{req.LastSeenMentionAt, req.ConversationID, caller, req.LastSeenMentionAt},
				applied.Args...)...,
		))
	}

	// One commit: the seq where the guard holds, the record, the advance, the
	// event for sync.deltas replay. Wake-as-notification (IDs) after it — the
	// client's SyncEngine pulls the real event from the events log, exactly
	// like receipt.cursor.advanced; the apply handler no-ops for peers.
	w.Commit(oh.Write{
		Home: home,
		Guard: oh.Cond{SQL: `EXISTS (SELECT 1 FROM conversation_participants
		       WHERE conversation_id = ? AND user_id = ?
		         AND ((? <> '' AND (last_seen_reaction_at IS NULL OR last_seen_reaction_at < ?))
		           OR (? <> '' AND (last_seen_mention_at IS NULL OR last_seen_mention_at < ?))))`,
			Args: []interface{}{req.ConversationID, caller,
				req.LastSeenReactionAt, req.LastSeenReactionAt, req.LastSeenMentionAt, req.LastSeenMentionAt}},
		Change: change,
		Event:  w.Event(home, "participant.seen-cursor.advanced", eventData, ids, 0),
	}, oh.Done(map[string]interface{}{"advanced": true}), oh.Done(map[string]interface{}{"advanced": false}))
}
