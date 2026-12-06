package oramahost

import (
	"encoding/json"
	"fmt"
)

// A PUSH TO ONE DEVICE (every wake).
//
// Every push goes to one device: the phone registered a push TOPIC with Orama
// (a 32-byte secret it keeps; Orama stores only SHA-256 of it, the topic id),
// with a topic capability and no session (`POST
// /v1/push/topics/relayed`), and named the id on its mailbox row
// (`mailbox.push-topic`). `push_send_topic` delivers to the one provider token
// registered under that id, in this function's namespace. Orama's
// `push_devices` (account ↔ token) is not read or written by any function: it
// was emptied by migration 0314.
//
// The wake names no account: it carries the device's tag `t` (16 lowercase
// hex), which the DEVICE computed from its topic secret and its mailbox id and
// registered with the topic id; the server cannot compute it (it holds no
// secret) and copies it verbatim. The phone maps `t` to the account it serves.
// Each account on a phone has its own topic pair.
//
// A deposit's and a ring's push go to the mailbox's own device
// (mailbox-push-handler). Every other wake is the ACCOUNT's (a public group's
// message, an invitation, a join request, a Space, the badge, a subscription,
// a security alert; prekeys_low to the one device it names): it goes to each
// device of the account that stands (AccountPushDevicesSQL) and named an alert
// topic, one push_send_topic per device, the tag of that device in each.
//
// A topic that is not registered is no error: the host answers one result
// with reason TopicNotFound, the same for a topic never registered and one
// whose registration expired (30 days from the last registration; a push does not extend it). A topic a mailbox row names was
// registered by its device, so SendTopicWake counts it as LAPSED
// (WakeOutcome.TopicLapsed) and the caller says so by name (`topic_lapsed`).
// Nothing is cleared for it: the device registers again on its next pass
// (PushTopicKeeper).

// PushTopicNotFound is the per-result reason push_send_topic answers for a
// topic id its namespace does not hold (Orama hostfunctions/push_topic.go).
const PushTopicNotFound = "TopicNotFound"

// The providers a mailbox's alert topic is registered with
// (`mailboxes.push_provider`): apns (iOS), fcm (the Google Play build), ntfy
// (the APK). An iPhone also registers a VoIP topic (`voip_topic_id`), whose
// provider is always apns_voip.
const (
	PushProviderAPNs     = "apns"
	PushProviderFCM      = "fcm"
	PushProviderNtfy     = "ntfy"
	PushProviderAPNsVoIP = "apns_voip"
)

// IsPushAlertProvider reports whether p is a provider an alert topic may be
// registered with.
func IsPushAlertProvider(p string) bool {
	return p == PushProviderAPNs || p == PushProviderFCM || p == PushProviderNtfy
}

// IsPushTopicID reports whether s is a topic id as Orama derives it: 64
// lowercase hex (pkg/push/topic.go ValidateTopicID).
func IsPushTopicID(s string) bool { return isLowerHexOf(s, 64) }

// IsPushTag reports whether s is a device's push tag: 16 lowercase hex, the
// first 8 bytes of the device's HMAC (pushTag.ts). The server checks only the
// shape: it cannot compute it.
func IsPushTag(s string) bool { return isLowerHexOf(s, 16) }

func isLowerHexOf(s string, n int) bool {
	if len(s) != n {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isHexLower(s[i]) {
			return false
		}
	}
	return true
}

// PushSendTopic sends one message to the device registered under topicID and
// returns the host's per-device envelope (ok, devices attempted and succeeded, results). A
// Go error is a transport failure only; an unknown topic is a result whose
// Reason is PushTopicNotFound.
func PushSendTopic(topicID string, msg PushMessage) (PushSendResult, error) {
	var result PushSendResult
	if !IsPushTopicID(topicID) {
		return result, fmt.Errorf("push_send_topic: malformed topic id")
	}
	encoded, err := json.Marshal(msg)
	if err != nil {
		return result, fmt.Errorf("push_send_topic: marshal msg: %w", err)
	}
	raw := readGuestBuffer(rawPushSendTopic(
		strPtr(topicID), uint32(len(topicID)),
		bytePtr(encoded), uint32(len(encoded)),
	))
	if raw == "" {
		return result, fmt.Errorf("push_send_topic: host call returned empty envelope")
	}
	if err := json.Unmarshal([]byte(raw), &result); err != nil {
		return result, fmt.Errorf("push_send_topic: malformed envelope: %w", err)
	}
	return result, nil
}

// SendTopicWake builds the wake's legs and sends the ONE leg of `provider` to
// the topic: a topic is one provider's token, so the other legs have nowhere
// to go. The wake carries the tag of the device the topic is (w.Tag). It
// returns an error for a wake that could not be built or a provider the type
// has no leg for; a transport failure is logged (counts and the step only: no
// topic, tag or account) and counted. `who` names the caller in the log.
func SendTopicWake(who, topicID, provider string, w Wake, o WakeOpts) (WakeOutcome, error) {
	out := WakeOutcome{Devices: 1}
	if !IsPushTopicID(topicID) {
		return WakeOutcome{}, fmt.Errorf("push wake %q: malformed topic id", w.Type)
	}
	legs, err := w.Legs(o)
	if err != nil {
		return WakeOutcome{}, err
	}
	var leg *PushMessage
	for i := range legs {
		if legs[i].TargetProvider == provider {
			leg = &legs[i]
			break
		}
	}
	if leg == nil {
		return WakeOutcome{}, fmt.Errorf("push wake %q: no leg for provider %q", w.Type, provider)
	}
	result, sendErr := PushSendTopic(topicID, *leg)
	if sendErr != nil {
		out.TransportErrors++
		LogError(fmt.Sprintf("%s: push_topic_transport_error type=%s leg=%s err=%q", who, w.Type, provider, sendErr.Error()))
		return out, nil
	}
	out.Attempted += result.DevicesAttempted
	out.Succeeded += result.DevicesSucceeded
	out.Results = append(out.Results, result.Results...)
	for _, r := range result.Results {
		if r.Reason == PushTopicNotFound {
			out.TopicLapsed++
		}
	}
	return out, nil
}

// PushDevice is one device an account wake goes to: a standing device of the
// account whose mailbox row names an alert topic, its provider and its tag.
type PushDevice struct {
	UserID   string `json:"user_id"`
	TopicID  string `json:"push_topic_id"`
	Provider string `json:"push_provider"`
	Tag      string `json:"push_tag"`
}

// PushStandingSQL holds for a mailbox row `m` whose device STANDS: its
// credential is here and has not lapsed on the database clock — or it is the
// account's primary (named by the newest stored roster link), which keeps its
// wakes while it waits for its revive — and the account has not
// revoked it. This is the rule `prune-lapsed-push` applied to Orama's
// `push_devices`, now read where the wake is addressed: a phone
// lapsed in a drawer, sold or stolen is not woken for the account. A pending
// device has no credential (and no mailbox) and is not woken.
const PushStandingSQL = `EXISTS (SELECT 1 FROM device_credentials dc
	 WHERE dc.user_id = m.user_id AND dc.device_id = m.device_id
	   AND (dc.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
	        OR dc.device_id = COALESCE(
	             (SELECT json_extract(r.roster_blob, '$.primary_device_id')
	                FROM device_rosters r
	               WHERE r.user_id = dc.user_id
	               ORDER BY r.roster_version DESC LIMIT 1),
	             '')))
	 AND NOT EXISTS (SELECT 1 FROM revoked_devices rv
	                  WHERE rv.user_id = m.user_id AND rv.device_id = m.device_id)`

// AccountPushDevicesSQL reads the devices an account wake goes to, for every
// account of a JSON array at once (a fan-out's chunk is ONE statement), or for
// one device of them when the second and third args name it ('' for all).
// Args: the accounts as a JSON array, the device, the device again.
const AccountPushDevicesSQL = `SELECT m.user_id AS user_id, m.push_topic_id AS push_topic_id,
	 m.push_provider AS push_provider, m.push_tag AS push_tag
	 FROM mailboxes m
	 WHERE m.user_id IN (SELECT value FROM json_each(?))
	   AND (? = '' OR m.device_id = ?)
	   AND m.push_topic_id != '' AND m.push_provider != '' AND m.push_tag != ''
	   AND ` + PushStandingSQL + `
	 ORDER BY m.user_id, m.device_id`

// AccountPushDevicesOp is AccountPushDevicesSQL as a statement of a batch or a
// transaction.
func AccountPushDevicesOp(userIDs []string, deviceID string) DBOp {
	list, _ := json.Marshal(userIDs)
	return Query(AccountPushDevicesSQL, string(list), deviceID, deviceID)
}

// AccountPushDevices reads the devices an account wake goes to, by account. An
// account with none (no device named a topic, or none stands) is absent. A
// failed read is an error, never "no devices".
func AccountPushDevices(userIDs []string, deviceID string) (map[string][]PushDevice, error) {
	out := map[string][]PushDevice{}
	if len(userIDs) == 0 {
		return out, nil
	}
	op := AccountPushDevicesOp(userIDs, deviceID)
	var rows []PushDevice
	if err := DBQueryV2(op.SQL, op.Args, &rows); err != nil {
		return nil, err
	}
	for _, r := range rows {
		out[r.UserID] = append(out[r.UserID], r)
	}
	return out, nil
}

// SendDeviceWakes sends the wake to each device, with that device's tag: one
// push_send_topic per device, on the leg of its provider. A device whose row
// does not hold a sendable topic (a provider with no leg for the type, a
// malformed id or tag) is said by name and skipped; the others still go. It
// returns an error only for a wake that could not be built for any device.
func SendDeviceWakes(who string, devices []PushDevice, w Wake, o WakeOpts) (WakeOutcome, error) {
	var out WakeOutcome
	var firstErr error
	built := false
	for _, d := range devices {
		if !IsPushAlertProvider(d.Provider) {
			LogError(fmt.Sprintf("%s: push_device_unsendable type=%s step:provider", who, w.Type))
			continue
		}
		dw := w
		dw.Tag = d.Tag
		one, err := SendTopicWake(who, d.TopicID, d.Provider, dw, o)
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			LogError(fmt.Sprintf("%s: push_device_unsendable type=%s step:build", who, w.Type))
			continue
		}
		built = true
		out.add(one)
	}
	if !built && firstErr != nil {
		return out, firstErr
	}
	if out.TopicLapsed > 0 {
		LogError(fmt.Sprintf("%s: topic_lapsed type=%s count=%d", who, w.Type, out.TopicLapsed))
	}
	return out, nil
}

// SendAccountWake sends the wake to every standing device of the account that
// named an alert topic (deviceID "": all of them; otherwise that one only). A
// failed read is an error (the caller decides: release a claim, say it); an
// account with no such device is an outcome with Devices 0.
func SendAccountWake(who, userID, deviceID string, w Wake, o WakeOpts) (WakeOutcome, error) {
	devices, err := AccountPushDevices([]string{userID}, deviceID)
	if err != nil {
		return WakeOutcome{}, fmt.Errorf("push devices read: %w", err)
	}
	return SendDeviceWakes(who, devices[userID], w, o)
}

// THE PUSH-TOPIC BUDGET. A device names its topic on first serve, when its
// mailbox changes and when its pair is rotated (every 30 days; a
// re-registration keeps the topic id and names nothing); each account on a
// phone names its own pair for its own mailbox. 48 a day per account is room for
// every device of the account and its token changes, and bounds a client that
// loops.
const PushTopicCallsPerDay = 48

// ReasonPushTopicBudget — the reason of a RATE_LIMITED `mailbox.push-topic`.
const ReasonPushTopicBudget = "push_topic_budget"

// PushTopicBudgetKey is the account's push-topic budget in user_lookups.
func PushTopicBudgetKey(userID string) string { return "pushtopic:" + userID }

// AckPushTopicBudgetSpent charges one `mailbox.push-topic` call to the account
// and reports true when it may go on; otherwise it has answered.
func AckPushTopicBudgetSpent(userID string) bool {
	retryAfter, allowed, err := spendUnits(PushTopicBudgetKey(userID), 1, PushTopicCallsPerDay, PushTopicCallsPerDay)
	return ackBudget("mailbox-push-topic: step:budget_failed", ReasonPushTopicBudget, retryAfter, allowed, err)
}
