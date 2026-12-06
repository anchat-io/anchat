// prune-spaces — cron, hourly. The per-Space rows of a Space that has ended go: its seats (`space_participants`,
// with the hand and the stage they carry), the moderators' microphone decisions
// (`space_mutes`) and camera decisions (`space_video_mutes`). Nothing deleted
// them: every Space ever run kept a row for each person and device that sat in
// it, and a seat names the account and the device.
//
// WHAT STILL READS THEM AFTER THE END, AND SO WHAT STAYS.
//
//   - The `spaces` row STAYS, and it is what tells "pruned" from "never
//     existed": every function that takes a Space id answers a Space that
//     ended `SPACE_ENDED` (space-join, -kick, -hand, -stage, -mute, and
//     -heartbeat as "not seated") and an id the server never saw `NOT_FOUND`;
//     and a space-start sent again for a Space that ended answers the Space it
//     started (`deduped`), or `CONFLICT` for another's, instead of starting a
//     new one under the same id — the id of the SFU room. Deleted with its
//     seats, an ended Space would become the second answer for a straggler's
//     request. One row a Space, no person in it.
//   - no call history: it is each device's own, and the
//     server keeps no row of a Space's as a call.
//   - A seat freed and not yet RELEASED stays, and with it its Space's other
//     rows: `released_at IS NULL` on a freed seat is the SFU kick still owed
//     (0141), which space-reap settles every minute, and `SettleRoom` reads the
//     session to let go from the seat (0146). Deleting the seat would forget a
//     session the SFU still admits. Such a Space is pruned on the run after
//     the last of its seats is settled; the report counts the Spaces waiting
//     (`kept_owed`).
//   - A seat HELD in an ended Space cannot be: the end frees every seat in its
//     own commit, and a join inserts a seat only into a Space that has not
//     ended (the insert itself checks). Were one found, deleting it would hide
//     the break: it stays, and is said (`kept_held`, logged).
//
// Nothing else reads a mute or a seat of an ended Space: the join answer that
// lists the mutes, the admission to the room and its audible/visible state
// are all behind `SPACE_ENDED`, and a device keeps its own copy.
//
// ORDER AND SIZE. A run takes the Spaces oldest end first, pruneSpacesBatch at a
// time, each batch in ONE commit of three statements (under the 99 a commit
// holds, whatever the Spaces' seats); at most pruneSpacesRounds batches a run,
// and says whether it drained (`drained`): a backlog after a long outage is
// cleared over the next runs, never in one invocation that outlives its
// timeout. The seats go LAST in the commit: they are the evidence that nothing
// is owed, which every statement re-checks for itself at the moment it runs. A
// Space with rows left in any of the three tables is a candidate, so a mute
// that landed at the instant of the end (after a run that took the seats) is
// found by the next run.
//
// No clock is read: a Space is pruned by its state, not its age.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

const (
	// pruneSpacesBatch is how many Spaces one commit covers.
	pruneSpacesBatch = 50
	// pruneSpacesRounds bounds a run: 1000 Spaces, a few seconds.
	pruneSpacesRounds = 20
)

// spacesToPruneSQL selects the Spaces to prune: ended, with something left in
// the three tables, and no seat held or still owed its release. Oldest end
// first. A Space that cannot be pruned (kept) is not selected at all, so it
// never starves the others.
const spacesToPruneSQL = `SELECT s.space_id FROM spaces s
 WHERE s.ended_at IS NOT NULL
   AND (EXISTS (SELECT 1 FROM space_participants p WHERE p.space_id = s.space_id)
        OR EXISTS (SELECT 1 FROM space_mutes m WHERE m.space_id = s.space_id)
        OR EXISTS (SELECT 1 FROM space_video_mutes v WHERE v.space_id = s.space_id))
   AND NOT EXISTS (SELECT 1 FROM space_participants q
                    WHERE q.space_id = s.space_id
                      AND (q.left_at IS NULL OR q.released_at IS NULL))
 ORDER BY s.ended_at, s.space_id
 LIMIT ?`

// deleteOf is the delete of one table's rows of the Spaces `?` names (a JSON
// array of ids), each re-checked for the contract at the moment of the delete:
// still ended, no seat held or owed.
func deleteOf(table string) string {
	return `DELETE FROM ` + table + `
 WHERE space_id IN (SELECT value FROM json_each(?))
   AND EXISTS (SELECT 1 FROM spaces s
                WHERE s.space_id = ` + table + `.space_id AND s.ended_at IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM space_participants q
                    WHERE q.space_id = ` + table + `.space_id
                      AND (q.left_at IS NULL OR q.released_at IS NULL))`
}

// The three deletes, the seats last.
var (
	deleteMutesSQL      = deleteOf("space_mutes")
	deleteVideoMutesSQL = deleteOf("space_video_mutes")
	deleteSeatsSQL      = deleteOf("space_participants")
)

// keptSQL counts the ended Spaces whose seats are kept, by why: a freed seat
// still owed its release at the SFU (waiting for space-reap), or a seat still
// held after the end (never expected).
const keptSQL = `SELECT COUNT(DISTINCT CASE WHEN q.left_at IS NOT NULL AND q.released_at IS NULL THEN q.space_id END) AS owed,
        COUNT(DISTINCT CASE WHEN q.left_at IS NULL THEN q.space_id END) AS held
 FROM spaces s JOIN space_participants q ON q.space_id = s.space_id
 WHERE s.ended_at IS NOT NULL`

func main() {
	var seats, mutes, videoMutes, selected int64
	drained := false
	for round := 0; round < pruneSpacesRounds; round++ {
		var spaces []struct {
			SpaceID string `json:"space_id"`
		}
		if err := oh.DBQueryV2(spacesToPruneSQL, []interface{}{pruneSpacesBatch}, &spaces); err != nil {
			oh.AckDBError("prune-spaces: could not read the ended Spaces", err)
			return
		}
		if len(spaces) == 0 {
			drained = true
			break
		}
		ids := make([]string, 0, len(spaces))
		for _, s := range spaces {
			ids = append(ids, s.SpaceID)
		}
		raw, _ := json.Marshal(ids)
		res, err := oh.DBTransaction([]oh.DBOp{
			oh.Exec(deleteMutesSQL, string(raw)),
			oh.Exec(deleteVideoMutesSQL, string(raw)),
			oh.Exec(deleteSeatsSQL, string(raw)),
		})
		if err != nil {
			oh.AckDBError("prune-spaces: could not prune a batch of ended Spaces", err)
			return
		}
		if len(res.Results) != 3 {
			oh.AckError("STORAGE_ERROR", "the prune did not answer every statement", true)
			return
		}
		mutes += res.Results[0].RowsAffected
		videoMutes += res.Results[1].RowsAffected
		seats += res.Results[2].RowsAffected
		selected += int64(len(spaces))
		if len(spaces) < pruneSpacesBatch {
			drained = true
			break
		}
		if res.Results[0].RowsAffected+res.Results[1].RowsAffected+res.Results[2].RowsAffected == 0 {
			// Selected and nothing deleted: each Space was re-checked at the
			// delete and no longer qualified (a seat held or owed since the
			// read). Another round would select the same ones.
			break
		}
	}

	// The Spaces kept, by why. A count that could not be read is null: "none
	// kept" and "not counted" are different facts.
	var owed, held interface{}
	var kept []struct {
		Owed int64 `json:"owed"`
		Held int64 `json:"held"`
	}
	if err := oh.DBQueryV2(keptSQL, nil, &kept); err != nil || len(kept) != 1 {
		oh.LogError("prune-spaces: could not count the Spaces kept")
	} else {
		owed, held = kept[0].Owed, kept[0].Held
		if kept[0].Held > 0 {
			oh.LogError("prune-spaces: a seat is held in an ended Space; kept, and not expected")
		}
	}

	oh.AckOk(map[string]interface{}{
		"spaces_selected": selected,
		"seats":           seats,
		"mutes":           mutes,
		"video_mutes":     videoMutes,
		"drained":         drained,
		"kept_owed":       owed,
		"kept_held":       held,
	})
}
