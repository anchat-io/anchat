// conversation-sync-summary — handler for `conversation.sync-summary`. READ side.
//
// The authoritative per-conversation reconcile source. Returns, for
// each of the caller's live conversations, the id of its NEWEST (non-deleted)
// message. The client compares latest_message_id against its local store: if the
// row is ABSENT locally, this device silently dropped the tail (an events-log gap
// under follower divergence advanced the client's cursor PAST a message it never
// received) → the client fetches that conversation's newest page via
// messages.history and recovers it. Comparing the authoritative latest message
// (not an oplog cursor) is what catches the silent drop; running it in bulk on
// foreground/reconnect also covers conversations the user never opens — the
// phantom-badge class (a message the server counts unread forever because the
// recipient never got it).
//
// Read at consistency "none" — same as sync-deltas: the orama auto-gate routes
// none-reads off a follower that is behind on Raft apply, so "none" is both fast
// (follower-local when caught up) and correct (auto-degrades when stale). This is
// a low-frequency reconcile, not a hot path.
package main

import oh "anchat/serverless/oramahost"

// summarySQL is each live conversation's newest message. Every conversation the
// server holds is an archive (migration 0212), whose whole history every
// member is promised, so no join floor narrows it (a floor once withheld a
// private group's past from a member who came in later).
const summarySQL = `SELECT cp.conversation_id AS conversation_id,
        (SELECT m.message_id FROM messages m
          WHERE m.conversation_id = cp.conversation_id
            AND m.deleted_at IS NULL
          ORDER BY m.sent_at DESC, m.message_id DESC
          LIMIT 1) AS latest_message_id
 FROM conversation_participants cp
 INNER JOIN conversations c ON c.conversation_id = cp.conversation_id
 WHERE cp.user_id = ?
   AND cp.left_at IS NULL
   AND (cp.acceptance_status = 'ACCEPTED' OR cp.acceptance_status IS NULL)
   AND c.status != 'DELETED'`

// membershipSQL is, per GROUP the caller is an accepted member of, the highest
// conversation seq among the participant rows it may hold — the very set
// conversation.participants-snapshot serves it: every row, left ones included,
// another person's join request only to an accepted owner or admin. A row's
// server_seq moves with its membership alone (a read or a seen cursor moves it
// not), so a device whose own highest is lower missed a membership event and
// reads that one group whole. A room's members are its group's.
var membershipSQL = `SELECT cp.conversation_id AS conversation_id,
        (SELECT MAX(p.server_seq) FROM conversation_participants p
          WHERE p.conversation_id = cp.conversation_id
            AND (` + oh.NotOthersJoinRequestSQL("p") + `
                 OR cp.role IN ('OWNER', 'ADMIN'))) AS members_seq
 FROM conversation_participants cp
 INNER JOIN conversations c ON c.conversation_id = cp.conversation_id
 WHERE cp.user_id = ?
   AND cp.left_at IS NULL
   AND (cp.acceptance_status = 'ACCEPTED' OR cp.acceptance_status IS NULL)
   AND c.status != 'DELETED'
   AND c.conversation_type = 'GROUP'`

func main() {
	// Input-less, so ReadStdin never runs: capture the router's __reply_id
	// first, or an async dispatch's answer goes to stdout and is lost.
	oh.CaptureAsyncReply()
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}

	var rows []struct {
		ConversationID  string `json:"conversation_id"`
		LatestMessageID string `json:"latest_message_id"`
	}
	var memberships []struct {
		ConversationID string `json:"conversation_id"`
		MembersSeq     *int64 `json:"members_seq"`
	}
	if err := oh.DBQueryBatchIntoConsistency(
		[]oh.DBOp{oh.Query(summarySQL, caller), oh.Query(membershipSQL, caller, caller)},
		[]interface{}{&rows, &memberships},
		"none",
	); err != nil {
		oh.AckDBError("conversation summary read failed", err)
		return
	}

	// Drop conversations with no (non-deleted) messages — nothing to reconcile.
	out := make([]map[string]interface{}, 0, len(rows))
	for _, r := range rows {
		if r.LatestMessageID == "" {
			continue
		}
		out = append(out, map[string]interface{}{
			"conversation_id":   r.ConversationID,
			"latest_message_id": r.LatestMessageID,
		})
	}
	// A key of its own, beside `conversations`, whose entries stay as they were: a
	// build that does not know it reads none of it.
	seqs := make([]map[string]interface{}, 0, len(memberships))
	for _, m := range memberships {
		if m.ConversationID == "" || m.MembersSeq == nil {
			continue
		}
		seqs = append(seqs, map[string]interface{}{
			"conversation_id": m.ConversationID,
			"members_seq":     *m.MembersSeq,
		})
	}
	oh.AckOk(map[string]interface{}{"conversations": out, "membership_seqs": seqs})
}
