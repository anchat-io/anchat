// prekey-low-push-handler — triggered by PubSub on "prekeys:low". A fetch that
// left a device's one-time prekey pool below its low-water mark owed the device
// a wake (prekeys-fetch, oh.PrekeyLowWakeOps); the LIVE half of it went to the
// device's account topic, and this is the half for a phone whose app is not
// running: a SILENT push that gives the app the time to count its pool and fill
// it.
//
// SILENT MEANS NOTHING IS SHOWN. The iOS message carries no title, no body, no
// sound and no badge — only `content_available`, which the gateway turns into the
// aps `content-available` marker (orama pkg/push/providers/apns), and a small data
// envelope; the Android one carries no title and an empty body, so the ntfy
// provider posts the Data as the body, and nothing a person could read. If a
// visible notification were what it took to wake the app, this push would not be
// sent: a banner saying "your keys are low" is not something to show a person.
//
// IT GOES TO BOTH LEGS, AS TWO MESSAGES, because they are two different things.
// iOS (TargetProvider "apns") gets the silent `content-available` push below.
// Android (TargetProvider "ntfy") gets a WAKE: the ntfy subscriber is native code
// (NtfyForegroundService) that lives in the app's process, and a body it does not
// know falls to its plain branch and RENDERS as a notification — so the Android
// body is the Data of a kind it does know (`kind` "wake", `type` "prekeys_low"),
// which it never shows. It hands the wake to the running app's JavaScript when
// there is one, and starts a headless task when there is not
// (AnchatPrekeysLowTaskService), which counts the pool and fills it with the app
// closed. Both messages are built by oramahost.Wake, the one builder every push
// goes through.
//
// WHAT iOS ALLOWS. A `content-available` push wakes an app that is suspended or
// was ended by the system, for about 30 seconds, when Background App Refresh is
// on for it and the user has not force-quit it; the system throttles them (a few
// an hour) and may drop one in Low Power Mode. It is a hint, never a guarantee —
// which is why the pool is also counted at launch, connect and foreground.
//
// ONE PUSH REACHES EVERY DEVICE OF THE ACCOUNT on its platform: push_send
// addresses a user, not a device. Both messages name the device the pool belongs
// to and the client looks only when it is that one.
//
// Wake envelope (prekeys-fetch, PrekeyLowWakeOps):
//
//	{ "kind":"event", "topic":"prekeys:low", "data": {
//	    "topic":"prekeys:low", "seq":0, "type":"prekeys.low",
//	    "ids": {"user_id":"...", "device_id":"..."} }}
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"

	oh "anchat/serverless/oramahost"
)

type wakePayload struct {
	Topic string            `json:"topic"`
	Seq   uint64            `json:"seq"`
	Type  string            `json:"type"`
	IDs   map[string]string `json:"ids"`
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
		oh.LogError("prekey-low-push-handler: trigger delivery refused: " + refusal.String())
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	var wake wakePayload
	if err := json.Unmarshal(data, &wake); err != nil || wake.Type == "" {
		oh.LogError("prekey-low-push-handler: the wake inside the event is unreadable or has no type")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	if wake.Type != oh.PrekeysLowEvent {
		oh.AckOk(map[string]interface{}{"skipped": "wrong_event_type", "got": wake.Type})
		return
	}
	userID, deviceID := wake.IDs["user_id"], wake.IDs["device_id"]
	if userID == "" || deviceID == "" {
		oh.LogError("prekey-low-push-handler: wake without user_id or device_id")
		oh.AckOk(map[string]interface{}{"skipped": "missing_ids"})
		return
	}

	attempted, succeeded, err := sendSilentWake(userID, deviceID)
	if err != nil {
		oh.LogError(fmt.Sprintf("prekey-low-push-handler: wake not sent user=%s device=%s err=%q",
			userID, deviceID, err.Error()))
	}
	oh.LogInfo(fmt.Sprintf("prekey-low-push-handler: summary user=%s device=%s attempted=%d succeeded=%d",
		userID, deviceID, attempted, succeeded))
	oh.AckOk(map[string]interface{}{
		"user_id":   userID,
		"device_id": deviceID,
		"attempted": attempted,
		"succeeded": succeeded,
	})
}

// sendSilentWake pushes the device whose pool is low, and it alone:
// the wake goes to the push topic that device named on its mailbox row, so no
// other device of the account is woken for it. Its `deviceId` stays in the
// wake (every SHARED id is taken out): it is the receiving device's
// own id, sent to that device alone, and its keeper checks by it that the
// wake is its own. It logs what the device answered, so a
// push that reached nobody (no topic named, the device not standing, a token
// the provider refused) reads as such. A failed read, or a send whose transport
// failed, is an error.
func sendSilentWake(userID, deviceID string) (attempted, succeeded int, err error) {
	out, err := oh.SendAccountWake("prekey-low-push-handler", userID, deviceID,
		oh.Wake{Type: oh.WakePrekeysLow, DeviceID: deviceID}, oh.WakeOpts{})
	if err != nil {
		return 0, 0, err
	}
	for _, r := range out.Results {
		oh.LogInfo(fmt.Sprintf("prekey-low-push-handler: push device=%s provider=%s success=%t http=%d reason=%q",
			deviceID, r.Provider, r.Success, r.HTTPStatus, r.Reason))
	}
	if out.Devices == 0 {
		oh.LogInfo("prekey-low-push-handler: no_topic device=" + deviceID + " — the device named no push topic, or does not stand")
	}
	if out.TransportErrors > 0 {
		err = fmt.Errorf("%d send(s) could not be made", out.TransportErrors)
	}
	return out.Attempted, out.Succeeded, err
}
