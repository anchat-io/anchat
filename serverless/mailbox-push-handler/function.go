// mailbox-push-handler — triggered by PubSub on "mailbox:deposited" and, for a
// ring (below), on "mailbox:rang" (oramahost/mailboxwake.go).
//
// An URGENT deposit landed in a mailbox (mailbox-deposit publishes the trigger
// only for a deposit its sender marked `urgent`; the trigger names the mailbox
// and the deposit's position, nothing else; a deposit that is not urgent wakes
// a connected device and never comes here). The mailbox's DEVICE is pushed,
// for EVERY urgent deposit: the "one push per batch" gate it had
// (`push_armed`, re-armed by the ack) silenced an iPhone's second message,
// because a phone whose app is closed never acks.
//
// A TRIGGER DELIVERED TWICE PUSHES ONCE. Pubsub delivers at least once; the
// gate used to absorb a second delivery, so the handler now claims the
// deposit's position before it pushes (oh.MailboxPushClaimSQL, the mailbox's
// `pushed_seq` mark, raised only upward), in the commit that reads the owner.
// Only the run whose claim moved the mark pushes. A claim is never given back:
// the trigger is not retried (retry.count 0), and the next urgent deposit has
// a higher position and pushes on its own.
//
// EVERY DEPOSIT PUSH IS THE SAME: `{ v, type: "deposit", t }`,
// nothing else: `t` is the device's tag for this
// mailbox, never the account. The server cannot know what a
// deposit is; the sender's `urgent` bit decides only whether this runs, and
// is not in the trigger (an interim measure). Android: the
// ntfy service wakes the app, which pulls, opens and composes (a muted chat, a
// request, a receipt decided on the device). iOS: the alert with
// mutable-content; until the Notification Service Extension runs a person sees the placeholder "New message".
//
// A PUSH THAT FAILS AFTER THE CLAIM IS NOT RETRIED. The claim is never given
// back and the trigger is not redelivered (retry.count 0), so a push the gateway
// could not be asked, or a device that refused, is said in the counts and lost;
// the next urgent deposit has a higher position, pushes on its own and tells the
// device to pull this one too: that deposit is the recovery.
//
// A LAPSED TOPIC IS SAID BY NAME. Orama
// forgets a topic 7 days after its last registration (TopicTTL) and answers a
// send to it TopicNotFound, the reason it also gives a topic never registered;
// the topic this run sends to is the one the device named on its row, so here
// it lapsed (the device has not re-registered for a week: closed, no wake
// reached it, or a build that never did) or was replaced. The run logs
// `topic_lapsed` (counts only) and answers `outcome: "topic_lapsed"`, never a
// plain ok that reads as delivered. Nothing is cleared: the device registers the
// same topic again on its next pass, and the wake still reached a connected
// device.
//
// THE PUSH HAS A BUDGET AND A SOUND OF ITS OWN (oramahost/mailboxpush.go). Any
// holder of a door may send urgent deposits, so a mailbox is pushed at most
// MailboxPushesPerHour an hour; over it the wake still reaches a connected
// device and no push goes (`skipped: push_budget`). An iPhone pushed again
// within the minute of the last audible push shows the banner without a sound.
// Both are decided in the claim's commit, from the same state
// the claim reads.
//
// ONE PUSH REACHES ONE DEVICE: the mailbox's own device, through
// the push topic it named on its mailbox row (`mailbox.push-topic`), on the one
// leg of that topic's provider (oh.SendTopicWake). A mailbox whose device has
// named no topic yet is not pushed (`skipped: no_topic`): a connected device was
// woken already, and the device pulls when it next connects. Two accounts on one
// phone share its topic until Orama P1; each mailbox has its own tag, which the
// phone maps to the account. push_devices is not read or written here.
//
// A QUIET WAKE (`ids.wake: "quiet"`, oramahost/mailboxwake.go): a deposit that
// tells nothing but must reach a device behind (an own device's read receipt).
// Claimed like any other, held under the quiet ceiling of the same budget,
// never audible and never marking the audible minute, and sent as the deposit
// wake in the background (WakeOpts.Background): the device pulls and shows
// nothing for it.
//
// A RING, triggered on "mailbox:rang": a ring
// deposit (its start, or its end) landed, and the trigger carries the ring seal
// `r` and the phase. The run claims THAT deposit's push (oh.MailboxRingClaimSQL,
// a row per ring deposit in `mailbox_rings`, never a high-water mark): never
// the deposit's `pushed_seq`, so a later urgent deposit's push cannot swallow
// a ring, nor a ring a message, nor one ring another. It reads no
// "Notifications" switch and spends no push budget of its own: calls off is
// `rings_off`, and a start's and an end's budgets are the door's and the
// mailbox's, all judged at the deposit. Then one push to the mailbox's device:
//
//   - start: an iPhone's VoIP topic (a PushKit push, CallKit reports the call
//     from the opened seal), an Android phone's alert topic (high, audible);
//   - end: the alert topic, an iPhone's background push, an Android data wake
//     that shows nothing (the phone stops the ring the seal names).
//
// A device with no topic for it is `skipped: no_topic`. The wake is
// `{v, type: "ring" | "ring.end", t, r, ts}`, `ts` the second this run sends
// it at (the phone bounds a ring's staleness by it).
//
// LOGGING: counts only. No mailbox, no account, no position and no seal: the
// trigger runs for every urgent deposit and every ring, and a line naming the
// mailbox beside a time is a timeline of who is written to.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"

	oh "anchat/serverless/oramahost"
)

type wakePayload struct {
	Type string            `json:"type"`
	Seq  int64             `json:"seq"`
	IDs  map[string]string `json:"ids"`
}

// ringOwnerSQL reads the mailbox's device's push topics, provider and tag for
// a ring (no "Notifications" switch: a ring is judged at the deposit).
const ringOwnerSQL = `SELECT m.user_id AS user_id, m.push_topic_id AS push_topic_id,
	 m.push_provider AS push_provider, m.voip_topic_id AS voip_topic_id, m.push_tag AS push_tag
	 FROM mailboxes m WHERE m.mailbox_id = ?`

// ownerSQL reads whose mailbox it is, its device's push topic, provider and
// tag, and whether that account has the Settings "Notifications"
// switch off (oh.NotificationsOffSQL, the one
// definition every push handler shares; a deposit is never a call, so off
// means no push). On a phone, the deposit push ignored the switch, so
// an iPhone rang for every DM with notifications off, unlike main.
var ownerSQL = `SELECT m.user_id AS user_id, m.push_topic_id AS push_topic_id,
	 m.push_provider AS push_provider, m.push_tag AS push_tag, ` + oh.NotificationsOffSQL("m.user_id") + ` AS off
	 FROM mailboxes m WHERE m.mailbox_id = ?`

func main() {
	input, err := io.ReadAll(os.Stdin)
	if err != nil || len(input) == 0 {
		oh.AckOk(map[string]interface{}{"skipped": "empty_input"})
		return
	}
	_, data, refusal := oh.TriggerEventData(input)
	if refusal != nil {
		oh.LogError("mailbox-push-handler: trigger delivery refused: " + refusal.String())
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	var wake wakePayload
	if err := json.Unmarshal(data, &wake); err != nil ||
		(wake.Type != oh.MailboxDepositedEvent && wake.Type != oh.MailboxRangEvent) {
		oh.LogError("mailbox-push-handler: the wake inside the event is unreadable or of another type")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	mailboxID := wake.IDs["mailbox_id"]
	if !oh.IsHex32(mailboxID) {
		oh.LogError("mailbox-push-handler: wake without a mailbox id")
		oh.AckOk(map[string]interface{}{"skipped": "missing_ids"})
		return
	}

	if wake.Seq < 1 {
		oh.LogError("mailbox-push-handler: wake without the deposit's position")
		oh.AckOk(map[string]interface{}{"skipped": "missing_ids"})
		return
	}
	if wake.Type == oh.MailboxRangEvent {
		pushRing(mailboxID, wake)
		return
	}

	// A quiet wake says so in the trigger; any other value there is a trigger
	// this build did not publish.
	quiet := false
	switch wake.IDs[oh.MailboxWakeKey] {
	case "":
	case oh.MailboxWakeQuiet:
		quiet = true
	default:
		oh.LogError("mailbox-push-handler: wake of a kind this build does not know")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}

	// Claim this deposit's push, decide its budget and its sound, and read the
	// owner, in one commit: only the run that moved the mark pushes.
	ownerAt := oh.MailboxPushClaimLen(quiet)
	res, err := oh.DBTransaction(append(oh.MailboxPushClaimOps(mailboxID, wake.Seq, oh.NowMillis(), quiet),
		oh.Query(ownerSQL, mailboxID)))
	if err != nil {
		oh.AckDBError("mailbox-push-handler: step:claim", err)
		return
	}
	claim := oh.ReadMailboxPushClaim(res, 0, quiet)
	if !claim.Claimed {
		// Claimed already: this trigger delivered again, or a later deposit's
		// push went first and told the device to pull. Or the mailbox is gone.
		oh.AckOk(map[string]interface{}{"skipped": "already_pushed"})
		return
	}
	if !claim.Push {
		// The mailbox's push budget is spent (a door holder's flood): the wake
		// already reached a connected device and the next pull finds the
		// deposit. The claim moved, so a redelivery pushes nothing either.
		oh.AckOk(map[string]interface{}{"skipped": "push_budget"})
		return
	}
	var owners []struct {
		UserID   string `json:"user_id"`
		TopicID  string `json:"push_topic_id"`
		Provider string `json:"push_provider"`
		Tag      string `json:"push_tag"`
		Off      int    `json:"off"`
	}
	if !oh.DecodeRows(res.At(ownerAt), &owners) || len(owners) != 1 || owners[0].UserID == "" {
		oh.LogError("mailbox-push-handler: step:owner a claimed mailbox with no owner read")
		oh.AckError("STORAGE_ERROR", "the mailbox's owner could not be read", true)
		return
	}
	if owners[0].Off != 0 {
		// The account switched notifications off: no push. The claim moved, so a
		// redelivery pushes nothing either; a connected device was woken already.
		oh.AckOk(map[string]interface{}{"skipped": "notifications_off"})
		return
	}
	owner := owners[0]
	if owner.TopicID == "" {
		// The device has named no push topic yet (an older build, or its
		// first registration has not landed): nothing to push to. The claim
		// moved; a connected device was woken already.
		oh.AckOk(map[string]interface{}{"skipped": "no_topic"})
		return
	}
	if !oh.IsPushTopicID(owner.TopicID) || !oh.IsPushAlertProvider(owner.Provider) || !oh.IsPushTag(owner.Tag) {
		oh.LogError("mailbox-push-handler: step:owner a mailbox row with a malformed push topic")
		oh.AckError("SERVER_ERROR", "the mailbox's push topic is malformed", false)
		return
	}
	out, err := oh.SendTopicWake("mailbox-push-handler", owner.TopicID, owner.Provider,
		oh.Wake{Type: oh.WakeDeposit, Tag: owner.Tag},
		oh.WakeOpts{QuietAPNs: !claim.Audible, Background: quiet})
	if err != nil {
		// The error names the type and the provider, never the topic or the tag.
		oh.LogError("mailbox-push-handler: step:wake not built: " + err.Error())
		oh.AckError("SERVER_ERROR", "the deposit wake could not be built", false)
		return
	}
	ackSent("deposit", out)
}

// ackSent answers a push that was asked of the gateway: its counts, and, for a
// topic the gateway no longer holds, the named outcome `topic_lapsed` with a
// log line (the kind and the count only: no mailbox, topic or tag).
func ackSent(kind string, out oh.WakeOutcome) {
	answer := map[string]interface{}{
		"outcome":          "sent",
		"attempted":        out.Attempted,
		"succeeded":        out.Succeeded,
		"transport_errors": out.TransportErrors,
		"topic_lapsed":     out.TopicLapsed,
	}
	if out.TopicLapsed > 0 {
		oh.LogError(fmt.Sprintf("mailbox-push-handler: topic_lapsed kind=%s count=%d", kind, out.TopicLapsed))
		answer["outcome"] = "topic_lapsed"
	}
	oh.AckOk(answer)
}

// pushRing pushes a ring (or its end) to the mailbox's device, once per ring
// deposit however often the trigger is delivered.
func pushRing(mailboxID string, wake wakePayload) {
	ring, phase := wake.IDs[oh.MailboxRangSealKey], wake.IDs[oh.MailboxRangPhaseKey]
	wakeType := ""
	switch phase {
	case oh.RingPhaseStart:
		wakeType = oh.WakeRing
	case oh.RingPhaseEnd:
		wakeType = oh.WakeRingEnd
	}
	if wakeType == "" || !oh.IsRingSeal(ring) {
		// Never the seal or the phase in the line: counts only.
		oh.LogError("mailbox-push-handler: a ring trigger without a seal or a phase")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(oh.MailboxRingClaimSQL, mailboxID, wake.Seq, oh.NowMinute(), mailboxID),
		oh.Query(ringOwnerSQL, mailboxID),
	})
	if err != nil {
		oh.AckDBError("mailbox-push-handler: step:ring_claim", err)
		return
	}
	if res.At(0).RowsAffected != 1 {
		// This ring's trigger delivered again (or the mailbox is gone).
		oh.AckOk(map[string]interface{}{"skipped": "already_rung"})
		return
	}
	var owners []struct {
		UserID   string `json:"user_id"`
		TopicID  string `json:"push_topic_id"`
		Provider string `json:"push_provider"`
		VoIP     string `json:"voip_topic_id"`
		Tag      string `json:"push_tag"`
	}
	if !oh.DecodeRows(res.At(1), &owners) || len(owners) != 1 || owners[0].UserID == "" {
		oh.LogError("mailbox-push-handler: step:ring_owner a claimed mailbox with no owner read")
		oh.AckError("STORAGE_ERROR", "the mailbox's owner could not be read", true)
		return
	}
	owner := owners[0]
	// The topic the ring goes to: an iPhone's start rings its PushKit topic;
	// everything else goes to the alert topic, on its provider's leg.
	topic, leg := owner.TopicID, owner.Provider
	if wakeType == oh.WakeRing && owner.Provider == oh.PushProviderAPNs {
		topic, leg = owner.VoIP, oh.PushProviderAPNsVoIP
	}
	if topic == "" {
		// No topic named yet: a connected device was woken by the deposit
		// already, and pulls the ring.
		oh.AckOk(map[string]interface{}{"skipped": "no_topic"})
		return
	}
	if !oh.IsPushTopicID(topic) || !oh.IsPushAlertProvider(owner.Provider) || !oh.IsPushTag(owner.Tag) {
		oh.LogError("mailbox-push-handler: step:ring_owner a mailbox row with a malformed push topic")
		oh.AckError("SERVER_ERROR", "the mailbox's push topic is malformed", false)
		return
	}
	out, err := oh.SendTopicWake("mailbox-push-handler", topic, leg,
		oh.Wake{Type: wakeType, Tag: owner.Tag, Ring: ring, RingSecond: oh.NowMillis() / 1000}, oh.WakeOpts{})
	if err != nil {
		oh.LogError("mailbox-push-handler: step:ring_wake not built: " + err.Error())
		oh.AckError("SERVER_ERROR", "the ring wake could not be built", false)
		return
	}
	ackSent("ring", out)
}
