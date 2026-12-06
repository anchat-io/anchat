// join-request-push-handler — triggered by PubSub on "requests:join". For each
// `join-request.created` wake (published by join-request-create/function.go when
// a user self-requests to join a public group), OS-pushes every group OWNER/ADMIN
// a content-free "join request" wake so an IDLE admin — one not subscribed to
// the conversation topic — still learns about the pending request.
//
// This is the push leg of the two-stage pubsub pattern (mirror of
// message-push-handler): join-request-create is the PRODUCER (publishes the
// push-trigger topic "requests:join"), this is the SUBSCRIBER (enriches +
// dispatches APNs+ntfy).
//
// De-duplication is an idempotent-consumer claim in a DEDICATED
// `request_push_log` table (shared with invitation-push-handler) keyed
// (request_key, user_id). The dedup business key for a join request is
// (request, recipient-admin): request_key = "join:<participant_id>:<seq>", the
// seq being the conversation's, allocated by the commit that wrote the request
// (a server fact, never the client's `requested_at`). A
// re-request after a cancel/decline is a commit of its own, so it WILL re-push
// to admins — correct, since it is a genuinely new request the admins must act
// on; how often an account may ask is its join-request budget's. Each
// (request, admin) is atomically claimed BEFORE its send, so a
// double-delivered wake only sends once. On transport failure the
// claim is released so a redelivery can re-attempt.
//
// Wake envelope shape (published by join-request-create/function.go via WrapWake
// on topic "requests:join"):
//
//	{ "kind":"event", "topic":"requests:join", "data": {
//	    "topic":"requests:join", "seq":<n>, "type":"join-request.created",
//	    "ids": {"conversation_id":"...", "user_id":"<requester>",
//	            "participant_id":"..."},
//	    "server_timestamp": <int64ms>
//	}}
//
// The gateway delivers it as {topic, data: <this>}; oh.TriggerEventData reads
// that and nothing else.
//
// The push is a content-free wake (oramahost.Wake): its type and nothing
// else, no conversation id, no requester and no position. The device says
// "Join request"; the tap opens /message-requests (the inbox that surfaces
// incoming join requests for owners/admins).
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"

	oh "anchat/serverless/oramahost"
)

type wakePayload struct {
	Topic           string            `json:"topic"`
	Seq             uint64            `json:"seq"`
	Type            string            `json:"type"`
	IDs             map[string]string `json:"ids"`
	ServerTimestamp int64             `json:"server_timestamp"`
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
		oh.LogError("join-request-push-handler: trigger delivery refused: " + refusal.String())
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	var wake wakePayload
	if err := json.Unmarshal(data, &wake); err != nil || wake.Type == "" {
		oh.LogError("join-request-push-handler: the wake inside the event is unreadable or has no type")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	if wake.Type != "join-request.created" {
		oh.AckOk(map[string]interface{}{"skipped": "non_join_request_created"})
		return
	}

	convID := wake.IDs["conversation_id"]
	requesterID := wake.IDs["user_id"]
	participantID := wake.IDs["participant_id"]
	// Each request is pushed once per admin. participant_id is REUSED
	// across re-requests (request→cancel→re-request ships the same id), so a
	// claim key of just "join:<participant_id>" deduped the second genuine
	// request against the first → admins never got a banner for the re-request.
	// The wake's seq — the conversation's, allocated by the request's own commit
	// — tells each request apart and is the same for every delivery of one
	// (it replaced the client's requested_at, which a sender
	// could make fresh on every send).
	if convID == "" || requesterID == "" || participantID == "" || wake.Seq == 0 {
		oh.LogError(fmt.Sprintf(
			"join-request-push-handler: missing ids in wake (conv=%q requester=%q participant=%q seq=%d)",
			convID, requesterID, participantID, wake.Seq,
		))
		oh.AckOk(map[string]interface{}{"skipped": "missing_ids"})
		return
	}

	if conversationGone(convID) {
		oh.AckOk(map[string]interface{}{"skipped": "conv_deleted"})
		return
	}

	// Recipients = OWNER/ADMIN of the group, EXCLUDING the requester (a member
	// requesting to re-join while still holding an admin role must not push to
	// themselves): the admins of the moment the push goes out.
	recipients := fetchAdmins(convID, requesterID)
	if len(recipients) == 0 {
		oh.AckOk(map[string]interface{}{"skipped": "no_admins"})
		return
	}

	// The Settings "Notifications" switch stops every push but a call's; the definition (a missing row is ON) is oramahost's
	// (notificationsgate.go). A failed read answers retryably: it is neither "off"
	// (a push dropped for good) nor "on" (a phone rung that its owner silenced).
	recipients, gateErr := oh.WithNotificationsOn(recipients)
	if gateErr != nil {
		oh.AckDBError("join-request-push-handler: notifications switch read failed", gateErr)
		return
	}
	if len(recipients) == 0 {
		oh.AckOk(map[string]interface{}{"skipped": "notifications_off"})
		return
	}

	pushed, failed := dispatchPushes(convID, participantID, wake.Seq, recipients)
	oh.LogInfo(fmt.Sprintf(
		"join-request-push-handler: dispatch_complete conv=%s participant=%s recipients=%d pushed=%d failed=%d",
		convID, participantID, len(recipients), len(pushed), failed,
	))

	oh.AckOk(map[string]interface{}{
		"conversation":   convID,
		"participant_id": participantID,
		"recipients":     len(recipients),
		"pushed":         len(pushed),
		"failed":         failed,
	})
}

// =============================================================================
// Enrichment
// =============================================================================

// conversationGone: the group is deleted or unreadable, so there is no request to
// tell anyone about. A failed read is logged and treated as gone: skip rather
// than push for a conversation that may not exist. No name is read.
func conversationGone(convID string) bool {
	var rows []struct {
		Deleted int64 `json:"deleted"`
	}
	if err := oh.DBQueryV2(
		`SELECT CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END AS deleted
		 FROM conversations WHERE conversation_id = ? LIMIT 1`,
		[]interface{}{convID}, &rows,
	); err != nil {
		oh.LogError("join-request-push-handler: conversation read failed: " + err.Error())
		return true
	}
	return len(rows) == 0 || rows[0].Deleted == 1
}

func fetchAdmins(convID, requesterID string) []string {
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if err := oh.DBQueryV2(
		`SELECT user_id FROM conversation_participants
		 WHERE conversation_id = ? AND left_at IS NULL
		   AND role IN ('OWNER', 'ADMIN')
		   AND `+oh.AcceptedMemberSQL,
		[]interface{}{convID}, &rows,
	); err != nil {
		// Surface the read failure loudly; return empty so we skip rather than
		// push to a wrong/empty recipient set.
		oh.LogError("join-request-push-handler: admin read failed: " + err.Error())
		return nil
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		if r.UserID == "" || r.UserID == requesterID {
			continue
		}
		out = append(out, r.UserID)
	}
	return out
}

// =============================================================================
// Push dispatch — mirror of message-push-handler.dispatchPushes (per-wallet fan,
// claim-before-send, release-on-transport-failure, APNs + ntfy dual leg).
// =============================================================================

func dispatchPushes(convID, participantID string, seq uint64, recipients []string) (pushed []string, failed int) {
	requestKey := "join:" + participantID + ":" + strconv.FormatUint(seq, 10)

	pushed = make([]string, 0, len(recipients))
	for _, uid := range recipients {
		won, claimErr := claimRecipient(requestKey, uid)
		if claimErr != nil {
			oh.LogError(fmt.Sprintf(
				"join-request-push-handler: claim_error key=%s uid=%s err=%q — skipping to avoid duplicate",
				requestKey, uid, claimErr.Error(),
			))
			failed++
			continue
		}
		if !won {
			oh.LogInfo(fmt.Sprintf(
				"join-request-push-handler: dedup_claim_lost key=%s uid=%s — concurrent invocation already pushing",
				requestKey, uid,
			))
			continue
		}

		// The content-free wake (oramahost.Wake): no group name, no
		// requester, and no id and no position: the request
		// rides the group's admins' topic, ONE counter for every admin, so its
		// seq would be a value every admin's wake shares. `{v, type, t}`: the
		// device says "Join request" and the tap opens the requests inbox. Each
		// standing device of the admin on its own push topic, with its tag and no
		// account. A failed read of the devices, like a wake not
		// built, gives the claim back.
		out, err := oh.SendAccountWake("join-request-push-handler", uid, "",
			oh.Wake{Type: oh.WakeJoinRequest},
			oh.WakeOpts{})
		if err != nil {
			oh.LogError("join-request-push-handler: wake not sent: " + err.Error())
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
		// the claim for a recipient no device of which took it.
		if out.TransportErrors > 0 {
			releaseClaim(requestKey, uid)
		}
	}
	return pushed, failed
}

// =============================================================================
// Idempotency — dedicated request_push_log table (shared with
// invitation-push-handler), keyed (request_key, user_id).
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
			"join-request-push-handler: release_claim_failed key=%s uid=%s err=%q",
			requestKey, userID, err.Error(),
		))
	}
}

// =============================================================================
// Small helpers
// =============================================================================
