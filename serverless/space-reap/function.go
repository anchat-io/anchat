// space-reap — cron, every minute.
//
// Four things end on their own, and nothing else would end them:
//   - a Space past its time limit (PREMIUM, 60 minutes) → ended at the limit,
//     TIME_LIMIT;
//   - a device silent for 90 s (the app killed, the phone off) → its seat
//     freed, 90–150 s after it went quiet (this runs once a minute);
//   - a seat held by someone who is no longer a member of the group → freed;
//     and a seat held by a device its account removed → freed here as the
//     floor: the roster writers free it in the same action as the removal
//     (oramahost.FreeRevokedSeats), and this catches the ones that
//     could not (an unreadable list, a failed commit, more seats than one
//     invocation frees);
//   - a Space whose host holds no seat any more (left, went silent, out of
//     the group) → ended, HOST: the host leaving ends it for everyone;
//   - a Space nobody has been in for 2 minutes → ended, EMPTY.
//
// And the SFU is held to it: every seat freed here
// is settled after its commit (SettleRoom — the person let go from the room
// once no seat of theirs is held), and every freed seat still owed a release —
// a kick that did not land, here or in any function — is settled again, at
// most spaceSettleBatch people a run (an invocation gets 100 SFU calls), drawn
// at random so every debt gets its turn. A SILENT seat is freed only if it is still silent when written:
// a heartbeat or a join in between wins.
//
// Each is done through the same helpers as the functions a person calls, so
// every member hears it the same way. The time comes from SQLite's clock. A
// read that fails is reported as failed, never as "nothing to do".
package main

import (
	oh "anchat/serverless/oramahost"
)

func main() {
	failed := []string{}

	timedOut := 0
	ids, ok := spaceIDs(`SELECT space_id FROM spaces
		WHERE ended_at IS NULL AND ends_at IS NOT NULL AND ends_at <= `+oh.NowSQL, nil)
	if !ok {
		failed = append(failed, "time_limit")
	}
	for _, id := range ids {
		s, found, ok := oh.LoadSpace(id)
		if !ok {
			failed = append(failed, "load:"+id)
			continue
		}
		if !found || s.EndedAt != "" {
			continue
		}
		if applied, err := oh.EndSpace(s, "TIME_LIMIT", s.EndsAt); err != nil {
			oh.LogError("space-reap: end " + id + ": " + err.Error())
			failed = append(failed, "end:"+id)
		} else if applied {
			timedOut++
		}
	}

	silent, okSilent := freeSeats(&failed, `SELECT p.space_id, p.user_id, p.seat_key
		 FROM space_participants p JOIN spaces s ON s.space_id = p.space_id
		 WHERE p.left_at IS NULL AND s.ended_at IS NULL
		   AND p.last_seen_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 seconds')`, "SILENT")
	if !okSilent {
		failed = append(failed, "silent")
	}
	removed, okRemoved := freeSeats(&failed, `SELECT p.space_id, p.user_id, p.seat_key
		 FROM space_participants p JOIN spaces s ON s.space_id = p.space_id
		 WHERE p.left_at IS NULL AND s.ended_at IS NULL
		   AND (NOT EXISTS (SELECT 1 FROM conversation_participants cp
		                    WHERE cp.conversation_id = s.conversation_id
		                      AND cp.user_id = p.user_id AND cp.left_at IS NULL
		                      AND (cp.acceptance_status IS NULL
		                           OR cp.acceptance_status = 'ACCEPTED'))
		        -- A device its account removed: its seat goes with it, and the
		        -- SFU lets that session go (SettleRoom).
		        OR EXISTS (SELECT 1 FROM revoked_devices r
		                   WHERE r.user_id = p.user_id AND r.device_id = p.device_id))`, "REMOVED")
	if !okRemoved {
		failed = append(failed, "removed")
	}

	// A Space whose host has gone — every seat of theirs freed (left, silent,
	// out of the group) — ends for everyone. Also the floor under a host's
	// leave whose own end did not land.
	hostGone := 0
	ids, ok = spaceIDs(`SELECT s.space_id FROM spaces s
		WHERE s.ended_at IS NULL
		  AND EXISTS (SELECT 1 FROM space_participants p
		              WHERE p.space_id = s.space_id AND p.user_id = s.host_user_id)
		  AND NOT EXISTS (SELECT 1 FROM space_participants p
		                  WHERE p.space_id = s.space_id AND p.user_id = s.host_user_id
		                    AND p.left_at IS NULL)`, nil)
	if !ok {
		failed = append(failed, "host_gone")
	}
	for _, id := range ids {
		s, found, ok := oh.LoadSpace(id)
		if !ok {
			failed = append(failed, "load:"+id)
			continue
		}
		if !found || s.EndedAt != "" {
			continue
		}
		if applied, err := oh.EndSpace(s, "HOST", oh.NowIso()); err != nil {
			oh.LogError("space-reap: end host-gone " + id + ": " + err.Error())
			failed = append(failed, "end:"+id)
		} else if applied {
			hostGone++
		}
	}

	empty := 0
	ids, ok = spaceIDs(`SELECT s.space_id FROM spaces s
		WHERE s.ended_at IS NULL
		  AND NOT EXISTS (SELECT 1 FROM space_participants p
		                  WHERE p.space_id = s.space_id AND p.left_at IS NULL)
		  AND COALESCE((SELECT MAX(p.left_at) FROM space_participants p
		                WHERE p.space_id = s.space_id), s.started_at)
		      < strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 minutes')`, nil)
	if !ok {
		failed = append(failed, "empty")
	}
	for _, id := range ids {
		s, found, ok := oh.LoadSpace(id)
		if !ok {
			failed = append(failed, "load:"+id)
			continue
		}
		if !found || s.EndedAt != "" {
			continue
		}
		if applied, err := oh.EndSpace(s, "EMPTY", oh.NowIso()); err != nil {
			oh.LogError("space-reap: end empty " + id + ": " + err.Error())
			failed = append(failed, "end:"+id)
		} else if applied {
			empty++
		}
	}

	settled, okSettle := settleOwed(&failed)
	if !okSettle {
		failed = append(failed, "owed")
	}

	oh.AckOk(map[string]interface{}{
		"timed_out":     timedOut,
		"silent_seats":  silent,
		"removed_seats": removed,
		"host_gone":     hostGone,
		"empty":         empty,
		"settled":       settled,
		"read_failed":   failed,
	})
}

func spaceIDs(query string, args []interface{}) ([]string, bool) {
	var rows []struct {
		SpaceID string `json:"space_id"`
	}
	if !oh.DBQueryInto(query, args, &rows) {
		oh.LogError("space-reap: read failed")
		return nil, false
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.SpaceID)
	}
	return out, true
}

func freeSeats(failed *[]string, query, reason string) (int, bool) {
	var seats []struct {
		SpaceID string `json:"space_id"`
		UserID  string `json:"user_id"`
		SeatKey string `json:"seat_key"`
	}
	if !oh.DBQueryInto(query, nil, &seats) {
		oh.LogError("space-reap: " + reason + " seats read failed")
		return 0, false
	}
	freed := 0
	for _, seat := range seats {
		s, found, ok := oh.LoadSpace(seat.SpaceID)
		if !ok {
			*failed = append(*failed, "load:"+seat.SpaceID)
			continue
		}
		if !found {
			continue
		}
		applied, err := oh.LeaveSeat(s, seat.UserID, seat.SeatKey, reason)
		if err != nil {
			oh.LogError("space-reap: free seat " + seat.SeatKey + ": " + err.Error())
			*failed = append(*failed, "free:"+seat.SeatKey)
			continue
		}
		if !applied {
			continue
		}
		freed++
		if err := oh.SettleRoom(s, seat.UserID); err != nil {
			// Owed on the freed seat: settleOwed below, or the next run.
			oh.LogError("space-reap: settle " + seat.SeatKey + ": " + err.Error())
			*failed = append(*failed, "settle:"+seat.SeatKey)
		}
	}
	return freed, true
}

// spaceSettleBatch bounds how many people one run settles: each is up to one
// SFU call, an invocation is given 100, and the frees and ends above spend
// some. Drawn at random: a fixed order would let people whose kicks keep
// failing (one Space on a broken SFU node) hold every other debt back for
// good. A fresh debt was just tried by the writer that freed it.
const spaceSettleBatch = 25

// settleOwed settles the freed seats still owed a release, person by person.
func settleOwed(failed *[]string) (int, bool) {
	var owed []struct {
		SpaceID string `json:"space_id"`
		UserID  string `json:"user_id"`
	}
	if !oh.DBQueryInto(`SELECT space_id, user_id FROM space_participants
		WHERE left_at IS NOT NULL AND released_at IS NULL
		GROUP BY space_id, user_id ORDER BY RANDOM() LIMIT ?`,
		[]interface{}{spaceSettleBatch}, &owed) {
		oh.LogError("space-reap: owed read failed")
		return 0, false
	}
	settled := 0
	for _, o := range owed {
		s, found, ok := oh.LoadSpace(o.SpaceID)
		if !ok {
			*failed = append(*failed, "load:"+o.SpaceID)
			continue
		}
		if !found {
			continue
		}
		if err := oh.SettleRoom(s, o.UserID); err != nil {
			oh.LogError("space-reap: settle owed " + o.SpaceID + ": " + err.Error())
			*failed = append(*failed, "settle:"+o.SpaceID)
			continue
		}
		settled++
	}
	return settled, true
}
