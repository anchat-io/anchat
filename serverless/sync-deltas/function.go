// sync-deltas — handler for `sync.deltas`. READ side.
//
// Returns events from the events log that occurred AFTER the client's
// `since_seq` cursor for the given topic. The client uses these to catch
// up after a WS gap or cold-start.
//
// Wire contract (matches src/infrastructure/sync/SyncEngine.ts):
//
//	Request:  { topic: string, since_seq: number, limit?: number, device_id: string }
//	Response: { events: SyncEvent[], latest_seq: number, has_more: boolean,
//	            gap: boolean, pruned_through_seq: number }
//	  - `gap`: the cursor is below what the 7-day prune removed. A
//	    seq hole is not a gap. A gap check that fails fails the whole request
//	    (retryable STORAGE_ERROR); it is never answered as `gap: false`.
//	  - `pruned_through_seq`: the highest seq the prune removed from the topic,
//	    read for every page: `gap` is judged against it for a
//	    cursor above 0, and it is where a page from a fresh cursor starts.
//
//	SyncEvent: { event_id, topic, seq, type, data, server_timestamp }
//	  - `data` is the decoded JSON object stored at write time (not a
//	    JSON string) — apply handlers consume it as Record<string, unknown>.
//
//	The router's `resume` frame no longer replays;
//	this is the one catch-up path.
package main

import (
	"encoding/json"
	"fmt"
	"strings"

	oh "anchat/serverless/oramahost"
)

type request struct {
	Topic    string `json:"topic"`
	SinceSeq uint64 `json:"since_seq"`
	Limit    int    `json:"limit,omitempty"`
	// The asking device — required; "" for an install that has not
	// provisioned yet. A device its account removed is served nothing
	// (oh.DeviceSyncFloor).
	DeviceID *string `json:"device_id"`
}

// The `events` table schema is (topic, seq, type, data, server_timestamp)
// with PRIMARY KEY (topic, seq) — there is no `event_id` column. The wire
// contract still ships an `event_id` field (client SyncEvent declares it
// even though nothing actually reads it), so we synthesize a deterministic
// `topic:seq` value below. Selecting a non-existent column silently returned
// 0 rows via the legacy V1 host fn, which masked the bug for weeks.
type eventRowRaw struct {
	Topic           string `json:"topic"`
	Seq             uint64 `json:"seq"`
	Type            string `json:"type"`
	Data            string `json:"data"`
	ServerTimestamp int64  `json:"server_timestamp"`
}

type eventRowOut struct {
	EventID         string                 `json:"event_id"`
	Topic           string                 `json:"topic"`
	Seq             uint64                 `json:"seq"`
	Type            string                 `json:"type"`
	Data            map[string]interface{} `json:"data"`
	ServerTimestamp int64                  `json:"server_timestamp"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	caller := oh.JwtSubjectUserID()
	if caller == "" {
		oh.AckError("AUTH_REQUIRED", "missing or invalid auth", false)
		return
	}
	if req.DeviceID == nil {
		oh.AckError("VALIDATION_FAILED", "device_id required (empty for an unprovisioned install)", false)
		return
	}
	if req.Topic == "" {
		oh.AckOk(map[string]interface{}{
			"events":     []interface{}{},
			"latest_seq": req.SinceSeq,
			"has_more":   false,
		})
		return
	}
	if req.Limit <= 0 || req.Limit > 1000 {
		req.Limit = 200
	}
	if !isAuthorizedForTopic(caller, req.Topic) {
		// Authorization failure: return empty, not an error. The client
		// subscribes to every topic it knows about and we don't want to
		// noisy-fail when a stale subscription survives a permission
		// change (e.g. participant removed from a group).
		//
		// BUT IT SAYS SO. "You may not read this" and "there is nothing to
		// read" were the same nine bytes on the wire, and a caller cannot tell
		// two facts apart when they are spelled identically. A client that just
		// joined — its accept still in flight — read the refusal as an empty
		// conversation and told the user there were no messages, in a group
		// full of them.
		//
		// The quiet-empty shape is kept because the reason for it is still
		// good; what it lacks is a name for itself.
		oh.AckOk(map[string]interface{}{
			"events":     []interface{}{},
			"latest_seq": req.SinceSeq,
			"has_more":   false,
			"authorized": false,
		})
		return
	}

	// Pull limit+1 so we can detect has_more without a second query.
	// Use DBQueryV2 (not DBQueryInto) so SQL errors surface instead of
	// becoming silent empty results — DBQueryInto returns false on host
	// failure but the legacy V1 path also turned out to return empty for
	// rows with payloads beyond an undocumented size limit, masquerading
	// as "no data" (root cause of the DM-flow regression).
	var raw []eventRowRaw
	// Plain "none" (local-follower, ~1ms, distributed). sync.deltas is the
	// canonical CATCH-UP read: it MUST observe every committed event or messages
	// are lost — and plain "none" is now safe for that because the gateway's
	// in-process auto-degrade gate (0.122.68) sits inside
	// BatchQueryConsistency: it reads the local raft /status and degrades a "none"
	// read to a leader-routed read whenever the follower is stale — keyed on BOTH
	// last_contact > 2s AND commit-applied gap > 50.
	//
	// Why NOT the explicit `freshness` primitive here: rqlite-native
	// freshness checks only last-leader-CONTACT time, so a follower that RECEIVES
	// the Raft log but is slow to APPLY it (single-threaded replay lag — the
	// actual cause of stale follower reads) still passes freshness and serves stale applied
	// state. The freshness path (BatchQueryFresh) also BYPASSES the auto-gate. The
	// commit-applied-gap check in the auto-gate is the only thing that catches
	// apply-lag, so plain "none" (which routes through it) is STRICTER + correct,
	// not just simpler. DBQueryBatch still surfaces per-op SQL errors (the
	// no-silent-empty intent that fixed an earlier DM-flow regression).
	//
	// The gap check rides in the SAME batch, AFTER the events read: one
	// round trip, and one failure that is a failure of the page. The order is
	// load-bearing. `prune-events-log` deletes events and raises the watermark in
	// ONE commit, so the two reads can disagree about a prune that lands between
	// them in only two ways. Events first, watermark second: the page still holds
	// the events, the watermark says "gap", and the client takes a snapshot it
	// did not need. The other way round: the page is missing the pruned events
	// and the watermark has not yet said so, and the client advances over them.
	// Only the first is allowed to happen.
	ops := []oh.DBOp{oh.Query(
		`SELECT topic, seq, type, data, server_timestamp
		 FROM events
		 WHERE topic = ? AND seq > ?
		 ORDER BY seq ASC
		 LIMIT ?`,
		req.Topic, req.SinceSeq, req.Limit+1)}
	dests := []interface{}{&raw}
	// A gap is only judged for since_seq > 0 (a fresh cursor is covered by the
	// initial backfill).
	//
	// The watermark is READ for every page, a fresh cursor's too: it is where a page from nothing really starts, and the client
	// records the seqs a page proves complete as held — (pruned_through,
	// latest] for a page from 0. Without it a new conversation's whole history,
	// pulled from 0, proved nothing, and the chat drew a boundary under every
	// message of it.
	var watermark []struct {
		PrunedThrough uint64 `json:"pruned_through"`
	}
	checkGap := req.SinceSeq > 0
	ops = append(ops, oh.Query(`SELECT pruned_through FROM event_seq WHERE topic = ?`, req.Topic))
	dests = append(dests, &watermark)
	if err := oh.DBQueryBatchIntoConsistency(ops, dests, "none"); err != nil {
		// A page whose gap check could not run is not a page without a gap.
		// It was once: the failed read left `gap` false, and a client whose
		// cursor lay in pruned history advanced over an incomplete stream.
		// The error is the HOST's classification (oh.AckDBError): retryable
		// when the failure is transient, final when the SQL itself is wrong.
		oh.AckDBError("events read failed", err)
		return
	}

	hasMore := len(raw) > req.Limit
	if hasMore {
		raw = raw[:req.Limit]
	}

	events := make([]eventRowOut, 0, len(raw))
	latest := req.SinceSeq
	for _, r := range raw {
		// `data` is stored as a JSON string. Decode it so the client
		// receives an object — apply handlers expect Record<string, unknown>.
		var dataObj map[string]interface{}
		if r.Data != "" {
			if err := json.Unmarshal([]byte(r.Data), &dataObj); err != nil {
				// Corrupt row: skip rather than crash the whole batch.
				continue
			}
		} else {
			dataObj = map[string]interface{}{}
		}
		// A row skipped above still advances `latest`: skipped, not withheld
		// for later.
		if r.Seq > latest {
			latest = r.Seq
		}
		events = append(events, eventRowOut{
			// Synthetic deterministic id — wire compat for the client's
			// SyncEvent type. Not stored in the `events` table.
			EventID:         fmt.Sprintf("%s:%d", r.Topic, r.Seq),
			Topic:           r.Topic,
			Seq:             r.Seq,
			Type:            r.Type,
			Data:            dataObj,
			ServerTimestamp: r.ServerTimestamp,
		})
	}

	// A DEVICE ITS ACCOUNT REMOVED IS SERVED NOTHING (oh.DeviceSyncFloor).
	// Only when there is something to serve: an empty page tells a removed
	// phone nothing, and the empty polls — most of them — cost no extra read.
	if len(events) > 0 {
		device, ok := oh.DeviceSyncFloor(caller, *req.DeviceID)
		if !ok {
			oh.AckError("STORAGE_ERROR", "device lookup failed", true)
			return
		}
		if device.Revoked {
			oh.AckError("DEVICE_REVOKED", "this device was removed from the account", false)
			return
		}
	}

	// Gap detection (a "history too long, start again"
	// answer). The events log is pruned at 7d. A client whose
	// since_seq is BELOW what was pruned has MISSED events between its cursor and
	// the oldest retained one — trusting these partial deltas would silently lose
	// data. Signal it so the client re-runs sync.backfill for this topic (snapshot
	// reset) instead of advancing on an incomplete stream.
	//
	// Judged against what was PRUNED (`event_seq.pruned_through`, the highest seq
	// prune-events-log removed from this topic), never against the oldest event
	// that remains. A topic's seqs have holes — a seq allocated by a
	// guarded write that applied nowhere has no event — and a hole right after the
	// cursor made `MIN(seq) > since_seq + 1` read as a prune: a snapshot backfill
	// on every device for a topic that lost nothing.
	//
	// `pruned_through_seq` is reported for every page, and 0 when nothing was
	// ever pruned. A topic with no `event_seq` row has never had a seq
	// allocated, so nothing was pruned from it; that is the one reading of an
	// empty answer, and it is a no.
	var through uint64
	if len(watermark) > 0 {
		through = watermark[0].PrunedThrough
	}
	// Below the watermark → the events in (since_seq, watermark] were pruned. At
	// or above it the next event the client needs was never deleted, however
	// far the seqs jump after the cursor.
	gap := checkGap && req.SinceSeq < through
	prunedThrough := through

	oh.AckOk(map[string]interface{}{
		"events":             events,
		"latest_seq":         latest,
		"has_more":           hasMore,
		"gap":                gap,
		"pruned_through_seq": prunedThrough,
	})
}

// isAuthorizedForTopic returns true if caller can read events from `topic`.
//
// Topics:
//   - conversation/{id} → must be participant
//   - group/{id}/admins → must be an owner or admin of the group
//   - user/{uid}/...    → must equal caller
//   - nothing else: the shared profile topic is gone;
//     a topic that is not one of these is refused like any unknown one
//   - presence has no events log: it is ephemeral, on gated per-user topics, so no presence topic is a sync topic.
func isAuthorizedForTopic(caller, topic string) bool {
	if strings.HasPrefix(topic, "user/") {
		rest := strings.TrimPrefix(topic, "user/")
		uid := rest
		if i := strings.Index(rest, "/"); i >= 0 {
			uid = rest[:i]
		}
		return uid == caller
	}
	// A group's admins' topic: its owner and admins alone, judged on
	// committed state at every read. A read that failed refuses: nothing of the
	// ban list is served on a guess.
	if id := oh.GroupAdminsTopicOf(topic); id != "" {
		allowed, ok := oh.AdminAccess(caller, id)
		return ok && allowed
	}
	if strings.HasPrefix(topic, "conversation/") {
		return oh.IsParticipant(conversationIDOf(topic), caller)
	}
	return false
}

// conversationIDOf extracts the id from a `conversation/<id>[/...]` topic.
func conversationIDOf(topic string) string {
	rest := strings.TrimPrefix(topic, "conversation/")
	if i := strings.Index(rest, "/"); i >= 0 {
		return rest[:i]
	}
	return rest
}
