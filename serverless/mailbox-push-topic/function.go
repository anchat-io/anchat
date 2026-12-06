// mailbox-push-topic — handler for the `mailbox.push-topic` op.
//
// A deposit's push goes to the device whose mailbox it landed in, through the
// push topic that device registered with Orama (`POST /v1/push/topics`). The
// device names it here, on its own mailbox row (the device the caller's session
// is bound to, which must stand):
//
//	{ alert: {topic_id, provider}, voip: {topic_id} | null, tag }
//
// `alert.topic_id` and `voip.topic_id` are Orama's ids (64 lowercase hex,
// SHA-256 of the phone's secret: the server never sees a secret); `provider`
// is apns, fcm or ntfy; `voip` is an iPhone's PushKit topic, required exactly
// when the provider is apns; `tag` is the device's 16-hex tag for this mailbox,
// which the wake carries in place of the account (the device computed it, the
// server copies it). A device draws new topics only on a provider token change
// (until Orama P1; its daily re-registration
// keeps the same ids and names nothing here), and names them again each time;
// the row holds the latest.
//
// A sign-out clears it: `{ clear: true }`, and nothing else,
// empties the row's topics, provider and tag, so the account — kept on the phone
// or forgotten — is pushed to that phone no more until it signs in again and
// names them anew. An account nobody is signed in to is never pushed to a phone
// (the app's own rule). The clear is charged to no budget: it
// writes only the caller's own row back to its empty state, and a sign-out
// refused by a spent budget would leave the phone pushed for an account it
// signed out of.
//
// Refused by name: VALIDATION_FAILED (`alert`, `voip`, `tag`, `clear`), NOT_FOUND
// `no_mailbox` (the device has not registered its mailbox), RATE_LIMITED
// `push_topic_budget` (48 a day per account; a clear is not charged).
//
// LOGGING: the step only — never a topic id, a tag or a mailbox: side by side
// with a time, a device's push address is who is pushed when.
package main

import (
	oh "anchat/serverless/oramahost"
)

// setTopicSQL names the device's push topics on its own mailbox row.
const setTopicSQL = `UPDATE mailboxes SET push_topic_id = ?, push_provider = ?, voip_topic_id = ?, push_tag = ?
 WHERE user_id = ? AND device_id = ?`

type alertTopic struct {
	TopicID  string `json:"topic_id"`
	Provider string `json:"provider"`
}

type voipTopic struct {
	TopicID string `json:"topic_id"`
}

// clearTopicSQL empties the device's own row: it names no push topic.
const clearTopicSQL = `UPDATE mailboxes SET push_topic_id = '', push_provider = '', voip_topic_id = '', push_tag = ''
 WHERE user_id = ? AND device_id = ?`

type request struct {
	Alert *alertTopic `json:"alert"`
	VoIP  *voipTopic  `json:"voip"`
	Tag   string      `json:"tag"`
	Clear *bool       `json:"clear"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if req.Clear != nil {
		// A clear names nothing else: a request that both clears and sets is not one.
		if !*req.Clear || req.Alert != nil || req.VoIP != nil || req.Tag != "" {
			oh.AckReason("VALIDATION_FAILED", "clear", false, nil)
			return
		}
		clearTopic(caller)
		return
	}
	if req.Alert == nil || !oh.IsPushTopicID(req.Alert.TopicID) || !oh.IsPushAlertProvider(req.Alert.Provider) {
		oh.AckReason("VALIDATION_FAILED", "alert", false, nil)
		return
	}
	// An iPhone rings through PushKit: its VoIP topic comes with its alert
	// topic, and no other device has one.
	wantsVoIP := req.Alert.Provider == oh.PushProviderAPNs
	if (req.VoIP != nil) != wantsVoIP || (req.VoIP != nil && !oh.IsPushTopicID(req.VoIP.TopicID)) {
		oh.AckReason("VALIDATION_FAILED", "voip", false, nil)
		return
	}
	if !oh.IsPushTag(req.Tag) {
		oh.AckReason("VALIDATION_FAILED", "tag", false, nil)
		return
	}
	deviceID, ok := oh.RequireOwnActiveDevice(caller)
	if !ok {
		return
	}
	if !oh.AckPushTopicBudgetSpent(caller) {
		return
	}
	voip := ""
	if req.VoIP != nil {
		voip = req.VoIP.TopicID
	}
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(setTopicSQL, req.Alert.TopicID, req.Alert.Provider, voip, req.Tag, caller, deviceID),
	})
	if err != nil {
		oh.AckDBError("mailbox-push-topic: step:update", err)
		return
	}
	if res.At(0).RowsAffected != 1 {
		// The device has no mailbox: it registers one first (`mailbox.register`).
		oh.AckReason("NOT_FOUND", "no_mailbox", false, nil)
		return
	}
	oh.AckOk(map[string]interface{}{})
}

// clearTopic empties the caller's own device's row. A device with no mailbox has
// nothing to clear: answered as the setter answers it.
func clearTopic(caller string) {
	deviceID, ok := oh.RequireOwnActiveDevice(caller)
	if !ok {
		return
	}
	res, err := oh.DBTransaction([]oh.DBOp{oh.Exec(clearTopicSQL, caller, deviceID)})
	if err != nil {
		oh.AckDBError("mailbox-push-topic: step:clear", err)
		return
	}
	if res.At(0).RowsAffected != 1 {
		oh.AckReason("NOT_FOUND", "no_mailbox", false, nil)
		return
	}
	oh.AckOk(map[string]interface{}{})
}
