// space-push-broadcaster — triggered by PubSub on "spaces:push".
// When a Space starts, every member of its group gets a normal push
// (not VoIP): a content-free "space started" wake that carries a position on
// the member's own feed and no id, never the host or the group's name. The
// device reads the group and the Space from its feed there; tapping it opens
// the group's chat, where the LIVE banner joins it.
//
// The producer is space-start, which publishes one wake per started Space after
// its commit. Nothing in the wake is trusted beyond the Space id: the Space is
// read back from `spaces` — it must exist, still be live, and its group and host
// are the row's — so a wake that names anything else pushes nothing.
//
// Recipients: the group's ACCEPTED members except the host, minus anyone who
// turned notifications off for the group or globally. No mute is read: a mute
// is the account's own sealed record, and the device that receives the wake
// decides from it whether to show it. One claim per (Space, member) in
// `request_push_log`, taken before the send and released only on a transport
// failure, so a wake delivered twice pushes once.
//
// Push payload (oramahost.Wake): type
// "space_started" + conversationId + spaceId → the chat.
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

// startedSpace is the Space a wake names, as the database says it is.
type startedSpace struct {
	SpaceID        string `json:"space_id"`
	ConversationID string `json:"conversation_id"`
	HostUserID     string `json:"host_user_id"`
	Live           int    `json:"live"`
}

// selfName is this function's name: the shards and continuations of a large
// group's push run it again (oh.RunFanout).
const selfName = "space-push-broadcaster"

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
	if shard, isShard, refused := oh.ReadFanoutShard(input); refused {
		oh.LogError("space-push-broadcaster: a fan-out shard that is not one")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	} else if isShard {
		data = shard.Job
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
			oh.LogError("space-push-broadcaster: trigger delivery refused: " + refusal.String())
			oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
			return
		}
	}
	var wake wakePayload
	if err := json.Unmarshal(data, &wake); err != nil || wake.Type == "" {
		oh.LogError("space-push-broadcaster: the wake inside the event is unreadable or has no type")
		oh.AckOk(map[string]interface{}{"skipped": "invalid_payload"})
		return
	}
	if wake.Type != "space.started" {
		oh.AckOk(map[string]interface{}{"skipped": "not_space_started"})
		return
	}
	spaceID := wake.IDs["space_id"]
	if spaceID == "" {
		oh.AckOk(map[string]interface{}{"skipped": "no_space_id"})
		return
	}

	s, found, ok := loadSpace(spaceID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the Space", true)
		return
	}
	if !found || s.Live == 0 {
		// Ended before the push went out (or never was): nothing to join.
		oh.AckOk(map[string]interface{}{"skipped": "not_live", "space_id": spaceID})
		return
	}

	// One push per group per 10 minutes: a Space started, ended and started
	// again in a loop would otherwise ring every member each time (security
	// review of S3). The start itself is not limited — only the noise. Judged
	// once, by the trigger's invocation: a shard is that decision's.
	if handed == nil {
		recent, ok := startedRecently(s)
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not read the group's recent Spaces", true)
			return
		}
		if recent {
			oh.AckOk(map[string]interface{}{"skipped": "cooldown", "space_id": spaceID})
			return
		}
	}

	recipients, ok := recipientsOf(s)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read who to tell", true)
		return
	}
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
	if len(recipients) == 0 {
		oh.AckOk(map[string]interface{}{"space_id": spaceID, "recipients": 0})
		return
	}

	job, err := json.Marshal(wake)
	if err != nil {
		oh.AckError("SERVER_ERROR", "space-push-broadcaster: the wake could not be written for its shards", false)
		return
	}
	tally := oh.RunFanout(fanoutJob(s, job), recipients, nil, start)
	oh.LogInfo(fmt.Sprintf(
		"space-push-broadcaster: dispatch_complete space=%s conv=%s recipients=%d pushed=%d failed=%d taken=%d shards=%d continued=%d",
		s.SpaceID, s.ConversationID, len(recipients), tally.Pushed, tally.Failed, tally.Taken, tally.Shards, tally.Continued,
	))
	oh.AckOk(map[string]interface{}{
		"space_id":   s.SpaceID,
		"recipients": len(recipients),
		"pushed":     tally.Pushed,
		"failed":     tally.Failed,
		"taken":      tally.Taken,
		"shards":     tally.Shards,
		"continued":  tally.Continued,
	})
}

// loadSpace reads the Space (no name: a push carries none). found=false
// when there is no such Space in a GROUP that still exists; ok=false when the
// read failed.
func loadSpace(spaceID string) (startedSpace, bool, bool) {
	var rows []startedSpace
	if err := oh.DBQueryV2(
		`SELECT s.space_id, s.conversation_id, s.host_user_id,
		        CASE WHEN s.ended_at IS NULL
		              AND (s.ends_at IS NULL OR s.ends_at > `+oh.NowSQL+`)
		             THEN 1 ELSE 0 END AS live
		 FROM spaces s
		 JOIN conversations c ON c.conversation_id = s.conversation_id
		      AND c.conversation_type = 'GROUP' AND c.deleted_at IS NULL
		 WHERE s.space_id = ? LIMIT 1`,
		[]interface{}{spaceID}, &rows,
	); err != nil {
		oh.LogError("space-push-broadcaster: space read failed: " + err.Error())
		return startedSpace{}, false, false
	}
	if len(rows) == 0 {
		return startedSpace{}, false, true
	}
	return rows[0], true, true
}

// spaceCooldown is how long after a Space started in a group the next one's
// start is not pushed again.
const spaceCooldown = "-10 minutes"

// startedRecently — another Space started in this group within the cooldown.
func startedRecently(s startedSpace) (bool, bool) {
	var rows []struct {
		N int `json:"n"`
	}
	if err := oh.DBQueryV2(
		`SELECT COUNT(*) AS n FROM spaces
		 WHERE conversation_id = ? AND space_id <> ?
		   AND started_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','`+spaceCooldown+`')`,
		[]interface{}{s.ConversationID, s.SpaceID}, &rows,
	); err != nil {
		oh.LogError("space-push-broadcaster: cooldown read failed: " + err.Error())
		return false, false
	}
	return len(rows) > 0 && rows[0].N > 0, true
}

// recipientsOf is every accepted member of the Space's group except its host,
// who has not silenced the group: notifications off for it, or notifications off
// altogether. A mute is the device's to apply.
func recipientsOf(s startedSpace) ([]string, bool) {
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if err := oh.DBQueryV2(
		`SELECT cp.user_id FROM conversation_participants cp
		 WHERE cp.conversation_id = ?
		   AND cp.left_at IS NULL
		   AND (cp.acceptance_status IS NULL OR cp.acceptance_status = 'ACCEPTED')
		   AND cp.user_id <> ?
		   AND COALESCE(cp.notifications_enabled, 1) = 1
		   AND `+oh.NotificationsOnSQL("cp.user_id"),
		[]interface{}{s.ConversationID, s.HostUserID}, &rows,
	); err != nil {
		oh.LogError("space-push-broadcaster: recipients read failed: " + err.Error())
		return nil, false
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		if r.UserID != "" {
			out = append(out, r.UserID)
		}
	}
	return out, true
}

// fanoutJob wakes each recipient's standing devices, each on its own push topic
// with its tag and no account (the devices of a chunk read in one
// statement by oh.RunFanout), content-free (oramahost.Wake). One claim per
// (Space, member) in `request_push_log`, a chunk's in one transaction
// (oh.RunFanout), taken before the send and given back only when the transport
// failed (or the devices could not be read), so a redelivery can try again; a
// member no device of which took it keeps the claim.
func fanoutJob(s startedSpace, job []byte) oh.FanoutJob {
	key := "space:" + s.SpaceID
	now := oh.NowMillis()
	return oh.FanoutJob{
		Function: selfName,
		Job:      job,
		Claim: func(uid string) oh.DBOp {
			return oh.Exec(
				`INSERT INTO request_push_log (request_key, user_id, sent_at) VALUES (?, ?, ?)
				 ON CONFLICT(request_key, user_id) DO NOTHING`,
				key, uid, now,
			)
		},
		Release: func(uid string) oh.DBOp {
			return oh.Exec(`DELETE FROM request_push_log WHERE request_key = ? AND user_id = ?`, key, uid)
		},
		// The Space's `space.started` as each member's own feed holds it: the wake carries that position and no id; the device
		// reads the group and the Space from its feed there.
		Position: &oh.FeedRef{Topic: oh.PositionFeed, EventType: oh.EventSpaceStarted,
			Field: oh.FieldSpaceID, Value: s.SpaceID},
		Send: func(uid string, devices []oh.PushDevice, _ bool, pos int64) oh.FanoutSent {
			out, err := oh.SendDeviceWakes(selfName, devices,
				oh.Wake{Type: oh.WakeSpaceStarted, Position: pos},
				oh.WakeOpts{})
			if err != nil {
				oh.LogError("space-push-broadcaster: wake not built: " + err.Error())
				return oh.FanoutTransportFailed
			}
			return out.Fanout()
		},
	}
}
