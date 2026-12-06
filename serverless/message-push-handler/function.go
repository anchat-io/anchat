// message-push-handler: triggered by PubSub on "messages:new". For each
// message wake, fetches sender + conversation + accepted participants + per-user
// notification gates in ONE batched read, then wakes every non-sender accepted
// participant who has notifications enabled: each of the recipient's standing
// devices on its own push topic (`oh.SendDeviceWakes`), the devices
// of a chunk of recipients read in one statement (oh.RunFanout).
//
// No mute is read: a mute is the account's own sealed record,
// for every conversation, and the server cannot read it. The device that
// receives the wake decides from its mute record whether to show it (and a
// mention's bypass of a mute with it). iOS shows the placeholder for a muted
// chat until the platform lets the extension compose. No DM
// reaches this handler either: a DM is a deposit, woken by mailbox-push-handler.
//
// De-duplication is an idempotent-consumer claim keyed on the globally-unique
// `message_id` (push_log PRIMARY KEY (message_id, user_id)): each recipient is
// atomically claimed BEFORE its send, so when the gateway double-delivers the
// `messages:new` wake only the single claim winner sends. On a
// transport failure the claim is released so a redelivery can re-attempt — the
// claim is the dedup, not a workaround for the gateway bug.
//
// Wake envelope shape (published by message-create/function.go via WrapWake):
//
//	{ "kind":"event", "topic":"messages:new", "data": {
//	    "topic":"messages:new", "seq":<n>, "type":"message.new",
//	    "ids": {"message_id":"...", "conversation_id":"...", "sender_id":"..."},
//	    "server_timestamp": <int64ms>
//	}}
//
// The gateway delivers it as {topic, data: <this>}; oh.TriggerEventData reads
// that and nothing else.
//
// The push is a content-free wake, built by oramahost.Wake,
// and it names no id: no
// conversation, message or group, which every member's wake would share. It
// carries `p`, the position of the message's `message.notice` on the
// RECIPIENT'S OWN feed (a pin: the notice of the pinned message), read for a
// chunk of recipients in one statement (oh.FanoutJob.Position); the device maps
// it to the chat and the message. The handler reads the message's metadata
// ONLY to decide (a mention rings through a conversation whose notifications
// are off, and always with sound); nothing it reads about the sender, the
// group or the message's shape reaches a payload.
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

type enrichment struct {
	convID    string
	messageID string
	senderID  string
	seq       uint64
	// convDeleted: the conversation is gone, so nothing is pushed.
	convDeleted bool
	// No parent group is read for a room's message any more: the
	// wake names no conversation, and the device's read of its own feed at the
	// position answers the room's group (oh.FeedPeekItemSQL, wakePosition.ts).
	participants     []participantRow
	notificationsOff map[string]struct{} // users with the Settings switch off
	// mentions drives the per-conversation notifications bypass and the sound
	// only (a user who switched a conversation's notifications off still gets
	// pushed if they were mentioned — industry default). Whether THIS recipient
	// was mentioned never reaches a payload: the device learns it from the
	// opened message.
	mentions    map[string]struct{} // user_ids mentioned in metadata.mentioned_user_ids
	isPinNotice bool                // A pin push (message_pinned), from the wake only
	// A pin PUSH has no SYSTEM notice row, so its deep-link target —
	// the PINNED message id — rides the wake (there is no notice row to look up).
	// Empty for normal messages (the deep-link is messageID itself).
	deepLinkMessageID string
}

type participantRow struct {
	userID        string
	notifyEnabled bool
}

// selfName is this function's name: the shards and continuations of a large
// group's push run it again (oh.RunFanout).
const selfName = "message-push-handler"

func main() {
	start := oh.NowMillis()
	input, err := io.ReadAll(os.Stdin)
	if err != nil || len(input) == 0 {
		oh.AckOk(map[string]interface{}{"skipped": "empty_input"})
		return
	}

	// A shard of a large group's push (oh.RunFanout): the wake it was cut from
	// and the recipients it was handed, judged again below like the wake itself.
	var data []byte
	var handed map[string]bool
	var audible []string
	if shard, isShard, refused := oh.ReadFanoutShard(input); refused {
		oh.LogError("message-push-handler: a fan-out shard that is not one")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	} else if isShard {
		data = shard.Job
		audible = shard.Audible
		handed = make(map[string]bool, len(shard.Recipients))
		for _, uid := range shard.Recipients {
			handed[uid] = true
		}
	} else {
		// The delivery is read by the one strict reader: a shape it
		// refuses is named with its key names, never its content.
		var refusal *oh.TriggerRefusal
		_, data, refusal = oh.TriggerEventData(input)
		if refusal != nil {
			oh.LogError("message-push-handler: trigger delivery refused: " + refusal.String())
			oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
			return
		}
	}
	var wake wakePayload
	if err := json.Unmarshal(data, &wake); err != nil || wake.Type == "" {
		oh.LogError("message-push-handler: the wake inside the event is unreadable or has no type")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	if wake.Type != "message.new" {
		oh.AckOk(map[string]interface{}{"skipped": "non_message_new"})
		return
	}
	convID := wake.IDs["conversation_id"]
	messageID := wake.IDs["message_id"]
	senderID := wake.IDs["sender_id"]
	if convID == "" || messageID == "" || senderID == "" {
		oh.LogError(fmt.Sprintf(
			"message-push-handler: missing ids in wake (conv=%q msg=%q sender=%q)",
			convID, messageID, senderID,
		))
		oh.AckOk(map[string]interface{}{"skipped": "missing_ids"})
		return
	}

	enr, err := fetchEnrichment(convID, senderID, messageID, wake.Topic, wake.Seq)
	if err != nil {
		oh.AckDBError("message-push-handler: enrichment fetch failed", err)
		return
	}

	// A pin push carries no SYSTEM notice row, so the pin signal +
	// deep-link target ride the wake ids (fetchEnrichment's messages-row lookup on
	// the synthetic <pin_id>:pin id returns nothing). No name rides the wake (message-pin
	// neither receives nor forwards one): a name does not go into a push.
	if wake.IDs["kind"] == "message_pinned" {
		enr.isPinNotice = true
		enr.deepLinkMessageID = wake.IDs["deep_link_message_id"]
	}

	if enr.convDeleted {
		oh.AckOk(map[string]interface{}{"skipped": "conv_deleted"})
		return
	}
	if len(enr.participants) == 0 {
		oh.AckOk(map[string]interface{}{"skipped": "no_participants"})
		return
	}

	recipients := selectRecipients(enr)
	if handed != nil {
		// A shard pushes only whom it was handed and the rows still choose.
		kept := recipients[:0]
		for _, uid := range recipients {
			if handed[uid] {
				kept = append(kept, uid)
			}
		}
		recipients = kept
	}
	oh.LogError(fmt.Sprintf(
		"message-push-handler: recipients_selected conv=%s msg=%s sender=%s participants=%d recipients=%d",
		enr.convID, enr.messageID, enr.senderID,
		len(enr.participants), len(recipients),
	))
	if len(recipients) == 0 {
		oh.AckOk(map[string]interface{}{
			"skipped":      "no_recipients_after_filter",
			"participants": len(enr.participants),
		})
		return
	}

	job, err := json.Marshal(wake)
	if err != nil {
		oh.AckError("SERVER_ERROR", "message-push-handler: the wake could not be written for its shards", false)
		return
	}
	tally := oh.RunFanout(fanoutJob(enr, job), recipients, audible, start)
	oh.LogError(fmt.Sprintf(
		"message-push-handler: dispatch_complete conv=%s msg=%s recipients=%d pushed=%d failed=%d taken=%d shards=%d continued=%d",
		enr.convID, enr.messageID, len(recipients), tally.Pushed, tally.Failed, tally.Taken, tally.Shards, tally.Continued,
	))

	oh.AckOk(map[string]interface{}{
		"message_id":   enr.messageID,
		"conversation": enr.convID,
		"recipients":   len(recipients),
		"pushed":       tally.Pushed,
		"failed":       tally.Failed,
		"taken":        tally.Taken,
		"shards":       tally.Shards,
		"continued":    tally.Continued,
	})
}

// =============================================================================
// Enrichment — single batched read
// =============================================================================

func fetchEnrichment(convID, senderID, messageID, topic string, seq uint64) (enrichment, error) {
	enr := enrichment{
		convID:           convID,
		messageID:        messageID,
		senderID:         senderID,
		seq:              seq,
		notificationsOff: map[string]struct{}{},
		mentions:         map[string]struct{}{},
	}

	ops := []oh.DBOp{
		oh.Query(
			`SELECT CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END AS deleted
			 FROM conversations WHERE conversation_id = ?`,
			convID,
		),
		oh.Query(
			// ACCEPTED only: a pending group invitee is not pushed every group
			// message before it accepts. (A DM request's PENDING recipient was the
			// one pending row pushed here; DMs left the server.)
			`SELECT user_id, COALESCE(notifications_enabled, 1) AS notify
			 FROM conversation_participants
			 WHERE conversation_id = ?
			   AND left_at IS NULL
			   AND acceptance_status = 'ACCEPTED'`,
			convID,
		),
		oh.Query(
			// The Settings switch: who of the participants has it OFF.
			// The definition is oramahost's alone (notificationsgate.go), shared with
			// every other push handler; a missing settings row is ON.
			`SELECT cp.user_id AS user_id
			 FROM conversation_participants cp
			 WHERE cp.conversation_id = ?
			   AND cp.left_at IS NULL
			   AND cp.acceptance_status = 'ACCEPTED'
			   AND `+oh.NotificationsOffSQL("cp.user_id"),
			convID,
		),
		// Message-level: the metadata JSON, for mentioned_user_ids only (the
		// notifications bypass in selectRecipients, and the sound). Single read, in the same transaction.
		oh.Query(
			`SELECT COALESCE(metadata, '') AS metadata
			 FROM messages WHERE message_id = ?`,
			messageID,
		),
	}

	result, err := oh.DBTransaction(ops)
	if err != nil {
		return enr, err
	}
	if len(result.Results) != len(ops) {
		return enr, fmt.Errorf("expected %d results, got %d", len(ops), len(result.Results))
	}

	// No name is read: the server holds none and a
	// push carries none.
	if rows := result.Results[0].Rows; len(rows) > 0 {
		enr.convDeleted = rowInt(rows[0], "deleted") == 1
	} else {
		enr.convDeleted = true
	}
	for _, row := range result.Results[1].Rows {
		uid := rowString(row, "user_id")
		if uid == "" {
			continue
		}
		enr.participants = append(enr.participants, participantRow{
			userID:        uid,
			notifyEnabled: rowInt(row, "notify") == 1,
		})
	}
	for _, row := range result.Results[2].Rows {
		uid := rowString(row, "user_id")
		if uid == "" {
			continue
		}
		enr.notificationsOff[uid] = struct{}{}
	}
	// Message-level: the mentions, for the notifications bypass and the sound.
	if rows := result.Results[3].Rows; len(rows) > 0 {
		if metaStr := rowString(rows[0], "metadata"); metaStr != "" {
			parseMessageMetadata(metaStr, &enr)
		}
	}
	return enr, nil
}

// MaxMentionsThatRing is how many people one message may mention and still
// ring through a conversation's notifications switched off.
// The mentions are read from the stored metadata, which message-create and
// message-edit cut to who can be mentioned (current accepted members not hidden
// by Ghost Trail); how many is still the sender's choice: without a bound one
// message mentioning every member of a group rang every silenced phone in it. A message that names more mentions no one: a person
// addresses a few people by name, never a crowd.
// Configuration, not protocol.
const MaxMentionsThatRing = 20

// parseMessageMetadata extracts the one field the DECISION takes from the
// message metadata JSON blob (see [src/core/use-cases/messages/sendMessage.ts]
// for the client-side shape): who is mentioned (the notifications bypass). Only a
// participant of the conversation is ever a recipient (selectRecipients walks
// the participants), so a mention of anyone else bypasses nothing.
//
// Whether a push is a pin's is NEVER read from here: the
// metadata is the sender's to write, and a client message calling itself a pin
// notice rang as one. A pin's push is the wake message-pin publishes
// (`ids.kind`), and nothing else. Attachments and replies are not read at all:
// their wording left the push with the rest of the content.
// Unknown keys are ignored — clients may add fields we don't yet understand.
func parseMessageMetadata(metaStr string, enr *enrichment) {
	var meta struct {
		MentionedUserIDs []string `json:"mentioned_user_ids"`
	}
	if err := json.Unmarshal([]byte(metaStr), &meta); err != nil {
		return // malformed JSON — no mentions; the message itself still pushes
	}
	named := map[string]struct{}{}
	for _, uid := range meta.MentionedUserIDs {
		if uid != "" && uid != enr.senderID {
			named[uid] = struct{}{}
		}
	}
	if len(named) > MaxMentionsThatRing {
		return
	}
	enr.mentions = named
}

// =============================================================================
// Recipient selection
// =============================================================================

func selectRecipients(enr enrichment) []string {
	out := make([]string, 0, len(enr.participants))
	for _, p := range enr.participants {
		if p.userID == enr.senderID {
			continue
		}
		_, isMentioned := enr.mentions[p.userID]

		// Per-conv notification gate. Mentions bypass — industry default:
		// switching a conv's notifications off silences chatter but @-mentions
		// still ring. Per-user global gate (user_settings.notifications_enabled
		// = 0) is hard-off and DOES still apply (user explicitly disabled all
		// push). A mute is not read: it is the device's to apply.
		if !p.notifyEnabled && !isMentioned {
			continue
		}
		if _, off := enr.notificationsOff[p.userID]; off {
			continue
		}
		// De-duplication is NOT done here. selectRecipients only applies the
		// notify/mention gates. Cross-invocation dedup (messages:new delivered twice) happens atomically per recipient in
		// dispatchPushes via claimRecipient(message_id, user_id) — the
		// idempotent-consumer claim is the single dedup point.
		out = append(out, p.userID)
	}
	return out
}

// =============================================================================
// Push dispatch
// =============================================================================

// fanoutJob is this message's push to its recipients (oh.RunFanout): the claim
// keyed on the globally-unique message id, the sound window per (recipient,
// conversation), and the wake. No badge: the server cannot count the
// account's unread (DMs and private groups are deposits), so the
// device composes it. A chunk's claims are one transaction
// and its sounds another, never a statement per recipient on its own.
func fanoutJob(enr enrichment, job []byte) oh.FanoutJob {
	now := oh.NowMillis()
	return oh.FanoutJob{
		Function: selfName,
		Job:      job,
		Claim:    func(uid string) oh.DBOp { return claimRecipient(enr.messageID, uid, now) },
		Release:  func(uid string) oh.DBOp { return releaseClaim(enr.messageID, uid) },
		Sound:    func(uid string) oh.DBOp { return claimSound(uid, enr.convID, now) },
		Position: positionOf(enr),
		Send: func(uid string, devices []oh.PushDevice, audible bool, pos int64) oh.FanoutSent {
			return sendRecipient(enr, uid, devices, audible, pos)
		},
	}
}

// sendRecipient sends one recipient's wake to each of its devices (one
// push_send_topic a device, the device's tag in it): pushed when any device took
// it; a transport failure gives the claim back (oh.RunFanout) so a gateway
// redelivery can re-attempt. Nothing taken and no transport error (every device
// refused, or its topic lapsed) keeps the claim: retrying on every redelivery
// is pointless and would re-send if a device later named a topic for an old
// message.
func sendRecipient(enr enrichment, uid string, devices []oh.PushDevice, audible bool, pos int64) oh.FanoutSent {
	// Sound rate. The first message in a conversation alerts and the
	// rest of the burst arrives as a silent banner (the sound claim, taken by
	// oh.RunFanout); nothing is withheld, only the sound is dropped. A mention
	// always alerts: being addressed directly is a different kind of event from
	// thread noise. The mention is read here to DECIDE; it never enters the payload.
	if _, mentioned := enr.mentions[uid]; mentioned {
		audible = true
	}
	out, err := oh.SendDeviceWakes(selfName, devices, wakeFor(enr, pos), oh.WakeOpts{Quiet: !audible})
	if err != nil {
		oh.LogError("message-push-handler: wake not built: " + err.Error())
		return oh.FanoutTransportFailed
	}
	return out.Fanout()
}

// positionOf is the event each recipient's wake is about, as the recipient's
// own feed holds it: the message's `message.notice` (written in
// the message's commit), and for a pin the notice of the PINNED message — a
// pin writes no feed copy of its own, and the notice of what it pins is what
// the member's feed holds. A pin's tap still lands on the pinned message, and
// its claim stays keyed on the synthetic `<pin_id>:pin` id.
func positionOf(enr enrichment) *oh.FeedRef {
	target := enr.messageID
	if enr.isPinNotice {
		target = enr.deepLinkMessageID
	}
	if target == "" {
		return nil
	}
	return &oh.FeedRef{Topic: oh.PositionFeed, EventType: oh.EventMessageNotice, Field: oh.FieldMessageID, Value: target}
}

// wakeFor is the content-free wake for one recipient: its type and the
// recipient's own position of the message (0: none in its feed's window, the
// device shows the generic wording). No conversation, room or message id: the
// device reads them from its own feed at the position.
func wakeFor(enr enrichment, pos int64) oh.Wake {
	w := oh.Wake{Type: oh.WakeMessage, Position: pos}
	if enr.isPinNotice {
		w.Type = oh.WakeMessagePinned
	}
	return w
}

// =============================================================================
// Idempotency record
// =============================================================================

// soundQuietWindowMs is how long one conversation stays silent for a recipient
// after it has alerted them. A burst of messages in the same thread
// makes ONE sound; everything after it lands as a silent banner until the window
// expires. The window is per (recipient, conversation) deliberately: a different
// person messaging you must still be able to reach you, which a device-wide
// cooldown would prevent. It mirrors how both platforms model this — APNs
// thread-id and Android's setOnlyAlertOnce are per-conversation, and neither has
// any notion of a global per-user cooldown.
//
// Measured from the last SOUND, not the last message: a silent push does not
// extend the window. So an actively running thread alerts once per window
// however many messages land in between — at one minute, at most one sound per
// minute per conversation. Device-tuned; 30s was tried first and left a chatty
// thread alerting twice a minute, which still read as noise.
const soundQuietWindowMs = 60_000

// claimSound decides whether THIS push may make a sound, and reserves the slot
// in the same statement: rows_affected 1 means the caller owns the alert.
//
// The read and the write have to be one atomic operation, for the same reason
// claimRecipient below is: two messages landing twenty milliseconds apart would
// both read "the window has expired" and both alert — reproducing the exact
// double-ding this exists to remove. The conditional upsert lets the database
// arbitrate: rows_affected is 1 for the single winner and 0 for everyone whose
// write was rejected by the WHERE clause. A chunk's are one transaction, taken
// only for the recipients this run claimed; a failed one is audible.
func claimSound(userID, conversationID string, now int64) oh.DBOp {
	return oh.Exec(
		`INSERT INTO push_quiet (user_id, conversation_id, last_sound_at)
		 VALUES (?, ?, ?)
		 ON CONFLICT(user_id, conversation_id) DO UPDATE SET last_sound_at = excluded.last_sound_at
		 WHERE push_quiet.last_sound_at <= ?`,
		userID, conversationID, now, now-soundQuietWindowMs,
	)
}

// claimRecipient reserves the (message_id, user_id) push slot BEFORE sending.
// INSERT ... ON CONFLICT DO NOTHING has rows_affected 1 for the single winner
// and 0 for every concurrent loser, so when the gateway double-delivers the
// messages:new wake and two handler instances race ~20ms apart,
// exactly one of them sends. This is the standard idempotent-consumer pattern
// for at-least-once delivery, not a workaround: the claim is the dedup. A
// chunk's claims are one transaction, each statement its own winner.
func claimRecipient(messageID, userID string, now int64) oh.DBOp {
	return oh.Exec(
		`INSERT INTO push_log (message_id, user_id, sent_at) VALUES (?, ?, ?)
		 ON CONFLICT(message_id, user_id) DO NOTHING`,
		messageID, userID, now,
	)
}

// releaseClaim gives a claim back after a transport failure so a gateway
// redelivery can re-attempt the send. Without this, a transient APNs/ntfy error
// would permanently burn the message to zero-delivery for that recipient — the
// failure mode that sank the earlier claim attempts. Only for a send that
// genuinely failed at transport (NOT a recipient with no device).
func releaseClaim(messageID, userID string) oh.DBOp {
	return oh.Exec(`DELETE FROM push_log WHERE message_id = ? AND user_id = ?`, messageID, userID)
}

// =============================================================================
// Small helpers
// =============================================================================

func rowString(row map[string]interface{}, key string) string {
	v, ok := row[key]
	if !ok || v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprintf("%v", v)
}

func rowInt(row map[string]interface{}, key string) int64 {
	v, ok := row[key]
	if !ok || v == nil {
		return 0
	}
	switch n := v.(type) {
	case float64:
		return int64(n)
	case int64:
		return n
	case int:
		return int64(n)
	}
	return 0
}
