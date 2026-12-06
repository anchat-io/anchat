// invitation-push-handler — triggered by PubSub on "requests:invite". For each
// `participants.added` wake (published by participant-add/function.go after it
// seats new invitees into a group), OS-pushes every freshly-added invitee a
// content-free "group invitation" wake so an IDLE invitee — one not
// draining their own user/<uid>/feed — still learns about the invitation.
//
// This is the push leg of the two-stage pubsub pattern (mirror of
// message-push-handler): participant-add is the PRODUCER (publishes the
// push-trigger topic), this is the SUBSCRIBER (enriches + dispatches APNs+ntfy).
//
// De-duplication is an idempotent-consumer claim in a DEDICATED
// `request_push_log` table keyed (request_key, user_id). The dedup business key
// is (invite-EVENT, invitee), NOT (conversation, invitee) — request_key =
// "invite:<conversation_id>:<invitee_user_id>:<seq>", where <seq> is the
// requests:invite wake seq, fresh per participant.add. Each invitee is atomically
// claimed BEFORE its send, so a double-delivered `requests:invite` wake (identical seq) only sends once. On transport failure the claim is
// released so a redelivery can re-attempt. The seq component is load-bearing: a
// permanent (conversation, invitee) key meant the FIRST invite claimed the pair
// forever, so a LEGITIMATE re-invitation after the invitee blocked-then-unblocked
// the group lost the claim and sent NO banner ("re-invite doesn't arrive"). A new
// add → new seq → fresh key → the re-invite DOES notify. (Same fixed-key no-op
// class as the block/unblock idempotency bugs, #117.)
//
// Wake envelope shape (published by participant-add/function.go via WrapWake):
//
//	{ "kind":"event", "topic":"requests:invite", "data": {
//	    "topic":"requests:invite", "seq":<n>, "type":"participants.added",
//	    "ids": {"conversation_id":"..."},
//	    "extra": {"added_user_ids":["...","..."], "inviter_user_id":"..."},
//	    "server_timestamp": <int64ms>
//	}}
//
// The gateway delivers it as {topic, data: <this>}; oh.TriggerEventData reads
// that and nothing else.
//
// The push is a content-free wake: type "group_invitation" and,
// no conversation id: `p`, the position of the invitation's
// `conversation.created` on the invitee's own feed (oramahost.Wake). The inviter's name and the group's name are the
// device's to compose; the tap opens /message-requests.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"

	oh "anchat/serverless/oramahost"
)

type wakePayload struct {
	Topic           string                 `json:"topic"`
	Seq             uint64                 `json:"seq"`
	Type            string                 `json:"type"`
	IDs             map[string]string      `json:"ids"`
	Extra           map[string]interface{} `json:"extra"`
	ServerTimestamp int64                  `json:"server_timestamp"`
}

func main() {
	input, err := io.ReadAll(os.Stdin)
	if err != nil || len(input) == 0 {
		oh.AckOk(map[string]interface{}{"skipped": "empty_input"})
		return
	}

	// The delivery is read by the one strict reader: a shape it
	// refuses is named with its key names, never its content.
	_, data, refusal := oh.TriggerEventData(input)
	if refusal != nil {
		oh.LogError("invitation-push-handler: trigger delivery refused: " + refusal.String())
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	var wake wakePayload
	if err := json.Unmarshal(data, &wake); err != nil || wake.Type == "" {
		oh.LogError("invitation-push-handler: the wake inside the event is unreadable or has no type")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	if wake.Type != "participants.added" {
		oh.AckOk(map[string]interface{}{"skipped": "non_participants_added"})
		return
	}

	convID := wake.IDs["conversation_id"]
	invitees := stringSliceFromExtra(wake.Extra, "added_user_ids")
	inviterID := stringFromExtra(wake.Extra, "inviter_user_id")
	if convID == "" || len(invitees) == 0 {
		oh.LogError(fmt.Sprintf(
			"invitation-push-handler: missing fields in wake (conv=%q invitees=%d inviter=%q)",
			convID, len(invitees), inviterID,
		))
		oh.AckOk(map[string]interface{}{"skipped": "missing_fields"})
		return
	}

	if conversationGone(convID) {
		oh.AckOk(map[string]interface{}{"skipped": "conv_deleted"})
		return
	}

	// Recipients = the invitees themselves (they want the push). The inviter is
	// req.AdminUserID and is NOT in `added` (participant-add only seats new
	// members), so it is naturally excluded — but defensively drop it anyway.
	recipients := make([]string, 0, len(invitees))
	for _, uid := range invitees {
		if uid == "" || uid == inviterID {
			continue
		}
		recipients = append(recipients, uid)
	}
	if len(recipients) == 0 {
		oh.AckOk(map[string]interface{}{"skipped": "no_recipients"})
		return
	}

	// The Settings "Notifications" switch stops every push but a call's; the definition (a missing row is ON) is oramahost's
	// (notificationsgate.go). A failed read answers retryably: it is neither "off"
	// (a push dropped for good) nor "on" (a phone rung that its owner silenced).
	recipients, gateErr := oh.WithNotificationsOn(recipients)
	if gateErr != nil {
		oh.AckDBError("invitation-push-handler: notifications switch read failed", gateErr)
		return
	}
	if len(recipients) == 0 {
		oh.AckOk(map[string]interface{}{"skipped": "notifications_off"})
		return
	}

	pushed, failed := dispatchPushes(convID, recipients, wake.Seq)
	oh.LogInfo(fmt.Sprintf(
		"invitation-push-handler: dispatch_complete conv=%s recipients=%d pushed=%d failed=%d",
		convID, len(recipients), len(pushed), failed,
	))

	oh.AckOk(map[string]interface{}{
		"conversation": convID,
		"recipients":   len(recipients),
		"pushed":       len(pushed),
		"failed":       failed,
	})
}

// =============================================================================
// Enrichment
// =============================================================================

// conversationGone: the group is deleted or unreadable, so there is no
// invitation to tell anyone about. A failed read is logged and treated as gone
// (no silent fallback): skip rather than push for a conversation that may not
// exist. No name is read.
func conversationGone(convID string) bool {
	var rows []struct {
		Deleted int64 `json:"deleted"`
	}
	if err := oh.DBQueryV2(
		`SELECT CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END AS deleted
		 FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{convID}, &rows,
	); err != nil {
		oh.LogError("invitation-push-handler: conversation read failed: " + err.Error())
		return true
	}
	return len(rows) == 0 || rows[0].Deleted == 1
}

// =============================================================================
// Push dispatch — mirror of message-push-handler.dispatchPushes (per-wallet fan,
// claim-before-send, release-on-transport-failure, APNs + ntfy dual leg).
// =============================================================================

func dispatchPushes(convID string, recipients []string, seq uint64) (pushed []string, failed int) {
	pushed = make([]string, 0, len(recipients))
	for _, uid := range recipients {
		// Per-ADD claim key (includes the requests:invite seq), NOT a permanent
		// (conversation, invitee) key. The old permanent key meant the FIRST invite
		// to a group claimed (conv, invitee) forever, so a LEGITIMATE re-invitation
		// after the invitee blocked-then-unblocked the group lost the claim and sent
		// NO banner ("re-invite doesn't arrive"). Each participant.add allocates a
		// fresh inviteSeq, so: a re-invite (new add → new seq) gets a fresh key and
		// DOES push, while a double-delivered SAME wake (identical seq)
		// still dedups. Same fixed-key no-op class as the block/unblock idempotency
		// bugs.
		requestKey := fmt.Sprintf("invite:%s:%s:%d", convID, uid, seq)
		won, claimErr := claimRecipient(requestKey, uid)
		if claimErr != nil {
			oh.LogError(fmt.Sprintf(
				"invitation-push-handler: claim_error key=%s uid=%s err=%q — skipping to avoid duplicate",
				requestKey, uid, claimErr.Error(),
			))
			failed++
			continue
		}
		if !won {
			oh.LogInfo(fmt.Sprintf(
				"invitation-push-handler: dedup_claim_lost key=%s uid=%s — concurrent invocation already pushing",
				requestKey, uid,
			))
			continue
		}

		// The content-free wake (oramahost.Wake): nothing about the
		// group or the inviter, and no id: the position of the
		// invitation's `conversation.created` on the INVITEE'S OWN feed, which
		// the device reads the group from. The tap opens the requests inbox.
		// Each standing device of the invitee on its own push topic, with its tag
		// and no account. A failed read of the position or the
		// devices, like a wake not built, gives the claim back: a redelivery
		// tries again.
		pos, err := oh.FeedPosition(oh.FeedRef{Topic: oh.PositionFeed, EventType: oh.EventConversationCreated,
			Field: oh.FieldConversationID, Value: convID}, uid)
		if err != nil {
			oh.LogError("invitation-push-handler: position not read: " + err.Error())
			releaseClaim(requestKey, uid)
			failed++
			continue
		}
		out, err := oh.SendAccountWake("invitation-push-handler", uid, "",
			oh.Wake{Type: oh.WakeGroupInvite, Position: pos},
			oh.WakeOpts{})
		if err != nil {
			oh.LogError("invitation-push-handler: wake not sent: " + err.Error())
			releaseClaim(requestKey, uid)
			failed++
			continue
		}
		if out.Succeeded > 0 {
			pushed = append(pushed, uid)
			continue
		}
		failed++
		// Release ONLY on transport failure so a redelivery can re-attempt; keep
		// the claim for a recipient no device of which took it (none named a
		// topic, or every one refused) — retrying on every redelivery is
		// pointless.
		if out.TransportErrors > 0 {
			releaseClaim(requestKey, uid)
		}
	}
	return pushed, failed
}

// =============================================================================
// Idempotency — dedicated request_push_log table (shared with
// join-request-push-handler), keyed (request_key, user_id).
// =============================================================================

func claimRecipient(requestKey, userID string) (bool, error) {
	rows, err := oh.DBExecuteV2(
		`INSERT INTO request_push_log (request_key, user_id, sent_at) VALUES (?, ?, ?)
		 ON CONFLICT(request_key, user_id) DO NOTHING`,
		[]interface{}{requestKey, userID, oh.NowMillis()},
	)
	if err != nil {
		return false, err
	}
	return rows == 1, nil
}

func releaseClaim(requestKey, userID string) {
	if _, err := oh.DBExecuteV2(
		`DELETE FROM request_push_log WHERE request_key = ? AND user_id = ?`,
		[]interface{}{requestKey, userID},
	); err != nil {
		oh.LogError(fmt.Sprintf(
			"invitation-push-handler: release_claim_failed key=%s uid=%s err=%q",
			requestKey, userID, err.Error(),
		))
	}
}

// =============================================================================
// Small helpers
// =============================================================================

// stringSliceFromExtra reads a []string out of the wake's Extra map. JSON
// decoded into map[string]interface{} yields []interface{} for arrays, so each
// element is coerced to string.
func stringSliceFromExtra(extra map[string]interface{}, key string) []string {
	if extra == nil {
		return nil
	}
	raw, ok := extra[key]
	if !ok {
		return nil
	}
	arr, ok := raw.([]interface{})
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, v := range arr {
		if s, ok := v.(string); ok && s != "" {
			out = append(out, s)
		}
	}
	return out
}

func stringFromExtra(extra map[string]interface{}, key string) string {
	if extra == nil {
		return ""
	}
	if s, ok := extra[key].(string); ok {
		return s
	}
	return ""
}
