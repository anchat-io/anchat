// cursor-badge-sync — the silent push that tells an account's other devices a
// chat was read (triggered by a cursor advance).
//
// Purpose: when a user reads a PUBLIC group (or one of its rooms) on one device
// (`receipt.cursor.update`), the account's other devices must take down that
// chat's notifications. A device behind is not connected and never hears the
// feed copy of the advance; this push is what reaches it.
//
// IT NAMES THE READ, NEVER A COUNT AND NEVER THE CHAT. It used to carry the account's
// unread total as counted on the server. Since DMs and private groups became
// deposits the server holds only the public groups' rows, so the total was
// theirs alone, often 0 — and an Android phone took a 0 for "everything was
// read" and dismissed every message notification it showed, a DM's included.
// The server cannot know the total any more, so it sends none: the device
// dismisses the chat's notifications only and composes its own badge. The chat
// is not in the wake either: a conversation id is what every
// member's wakes would share. The wake names the position of the read on the
// reader's own feed, and the device reads the chat there.
//
// Architecture: receipt-cursor-update publishes a wake on the
// `badges:cursor-advanced` flat broadcast topic with `ids.user_id` (whose cursor
// moved) and `ids.conversation_id` (the chat read: the group, or the room's own
// conversation). This function triggers on that topic and sends a content-free
// silent wake (oramahost.Wake, `badge.sync`) to every device of the user.
//
// "Silent" on iOS: content-available, no alert, no badge. On Android a
// `kind:"wake"` the native dispatch acts on without showing anything.
//
// Wake envelope shape (published by receipt-cursor-update):
//
//	{ "kind":"event", "topic":"badges:cursor-advanced", "data": {
//	    "topic":"badges:cursor-advanced", "seq":<n>,
//	    "type":"receipt.cursor.advanced",
//	    "ids": {"user_id":"<UUID>", "conversation_id":"<UUID>"}
//	}}
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"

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
		oh.LogError("cursor-badge-sync: trigger delivery refused: " + refusal.String())
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	var wake wakePayload
	if err := json.Unmarshal(data, &wake); err != nil || wake.Type == "" {
		oh.LogError("cursor-badge-sync: the wake inside the event is unreadable or has no type")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	if wake.Type != "receipt.cursor.advanced" {
		oh.AckOk(map[string]interface{}{"skipped": "wrong_event_type", "got": wake.Type})
		return
	}

	userID := wake.IDs["user_id"]
	if userID == "" {
		oh.LogError("cursor-badge-sync: missing user_id in wake.ids")
		oh.AckOk(map[string]interface{}{"skipped": "missing_user_id"})
		return
	}

	conversationID := wake.IDs["conversation_id"]
	if conversationID == "" {
		oh.LogError("cursor-badge-sync: missing conversation_id in wake.ids")
		oh.AckOk(map[string]interface{}{"skipped": "missing_conversation_id"})
		return
	}

	// A content-free wake on every leg (oramahost.Wake): iOS gets a
	// silent push (content-available, no alert) and Android a `kind:"wake"`
	// body, so its service never falls into the plain-text path. Neither names
	// the chat (a conversation id is a value every member who reads
	// it would carry): each carries `p`, the position of THIS read's
	// `receipt.cursor.advanced` on the reader's own feed (written in the
	// cursor's commit), and the device's tag `t`, never the account. The device reads the chat from its feed there. PushKit
	// devices are never reached: the wake goes to each standing device's ALERT
	// topic, one push_send_topic each. A read with no position in the window
	// sends nothing: a badge wake naming no read is a dismissal of nothing.
	pos, err := oh.FeedPosition(oh.FeedRef{Topic: oh.PositionFeed, EventType: oh.EventCursorAdvanced,
		Field: oh.FieldConversationID, Value: conversationID}, userID)
	if err != nil {
		oh.LogError("cursor-badge-sync: position not read: " + err.Error())
		oh.AckError("SERVER_ERROR", "badge position not read", true)
		return
	}
	if pos == 0 {
		oh.LogError("cursor-badge-sync: no_position: the reader's feed holds no such read in its window")
		oh.AckOk(map[string]interface{}{"skipped": "no_position"})
		return
	}
	out, err := oh.SendAccountWake("cursor-badge-sync", userID, "",
		oh.Wake{Type: oh.WakeBadgeSync, Position: pos},
		oh.WakeOpts{})
	if err != nil {
		oh.LogError("cursor-badge-sync: wake not sent: " + err.Error())
		oh.AckError("SERVER_ERROR", "badge wake not sent", true)
		return
	}
	totalAttempted, totalSucceeded := out.Attempted, out.Succeeded

	oh.LogInfo(fmt.Sprintf(
		"cursor-badge-sync: summary user=%s attempted=%d succeeded=%d",
		userID, totalAttempted, totalSucceeded,
	))

	oh.AckOk(map[string]interface{}{
		"user_id":   userID,
		"attempted": totalAttempted,
		"succeeded": totalSucceeded,
	})
}
