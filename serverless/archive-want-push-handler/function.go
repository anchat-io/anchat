// archive-want-push-handler — triggered by PubSub on "archive:wanted". A new want for a public
// group's key owed each holder account it signals a wake (archivekey-want,
// oh.ArchiveWantWakeOps); the live frames went to the sockets open at that
// instant, and this is the half for a holder whose app is not running: a SILENT push that gives
// the app the time to read the wants waiting for it and answer them.
//
// SILENT MEANS NOTHING IS SHOWN. iOS gets a `content-available` push (no title, no body, no
// sound, no badge); Android a wake envelope its native subscriber never renders. Both built by
// oramahost.Wake, the one builder every push goes through. A hint, never a guarantee: the holder
// also reads its waiting wants at every connect.
//
// IT NAMES NOTHING BUT THE DEVICE'S OWN TAG: `{v, type, t}` (type `archive_wants`). No
// conversation, no key, no asker: the device's wants-pending pass says where to look.
//
// IT GOES TO EVERY STANDING DEVICE OF THE HOLDER ACCOUNT that named a push topic: any of them
// holds the account's keys and may answer.
//
// Wake envelope (archivekey-want, ArchiveWantWakeOps):
//
//	{ "kind":"event", "topic":"archive:wanted", "data": {
//	    "topic":"archive:wanted", "seq":0, "type":"archive.wanted",
//	    "ids": {"user_id":"..."} }}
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
	// The delivery is read by the one strict reader: a shape it refuses is named with its key
	// names, never its content.
	_, data, refusal := oh.TriggerEventData(input)
	if refusal != nil {
		oh.LogError("archive-want-push-handler: trigger delivery refused: " + refusal.String())
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	var wake wakePayload
	if err := json.Unmarshal(data, &wake); err != nil || wake.Type == "" {
		oh.LogError("archive-want-push-handler: the wake inside the event is unreadable or has no type")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	if wake.Type != oh.ArchiveWantedEvent {
		oh.AckOk(map[string]interface{}{"skipped": "wrong_event_type", "got": wake.Type})
		return
	}
	holder := wake.IDs["user_id"]
	if holder == "" {
		oh.LogError("archive-want-push-handler: wake without user_id")
		oh.AckOk(map[string]interface{}{"skipped": "missing_ids"})
		return
	}

	out, err := oh.SendAccountWake("archive-want-push-handler", holder, "",
		oh.Wake{Type: oh.WakeArchiveWants}, oh.WakeOpts{})
	if err != nil {
		oh.LogError(fmt.Sprintf("archive-want-push-handler: wake not sent holder=%s err=%q", holder, err.Error()))
		// Said, as the low-pool handler says it: the want stands, and the holder reads it at its
		// next connect.
		oh.AckOk(map[string]interface{}{"skipped": "devices_unread"})
		return
	}
	if out.Devices == 0 {
		oh.LogInfo("archive-want-push-handler: no_topic holder=" + holder +
			" — no device of the account named a push topic, or none stands")
	}
	if out.TransportErrors > 0 {
		oh.LogError(fmt.Sprintf("archive-want-push-handler: %d send(s) could not be made holder=%s",
			out.TransportErrors, holder))
	}
	oh.LogInfo(fmt.Sprintf("archive-want-push-handler: summary holder=%s devices=%d attempted=%d succeeded=%d",
		holder, out.Devices, out.Attempted, out.Succeeded))
	oh.AckOk(map[string]interface{}{
		"devices":   out.Devices,
		"attempted": out.Attempted,
		"succeeded": out.Succeeded,
	})
}
