// prune-events-log — cron-trigger function. Ring-buffers the events log to
// 7 days. Beyond that, clients must do `sync.backfill` for state recon.
//
// WHAT WAS PRUNED IS RECORDED. `sync-deltas` must tell a client whose
// cursor lies in pruned history from one whose cursor merely has a seq hole
// after it (a seq allocated with no event behind it), and the oldest retained
// event cannot: it reads a hole as a prune. So the highest seq removed from
// each topic is written to `event_seq.pruned_through`, in the commit that
// removes it.
//
// IN BATCHES. The prune used to be two statements over the whole
// log: after a long outage the backlog was more than one 60-second run can
// delete, and a run that cannot finish removes nothing, every night. Now a run
// takes the oldest events a batch at a time (oh.PruneRun), each batch ONE
// commit of two statements over the same rows:
//
//   - the watermark of each topic in the batch moves up to the highest seq of
//     the batch on that topic (MAX with itself: it never moves down);
//   - every event of those topics at or below its watermark goes.
//
// So "pruned through W" still means everything at or below W is gone, exactly,
// after every commit: an event stamped a few ms under the cutoff but below an
// older-stamped one goes with it (the batch is the oldest by time, and a
// topic's events are in time order but for that skew, so the delete takes the
// batch and at most those few). An event with no `event_seq` row is never in a
// batch: nothing anchors a watermark to it, and kept it would hold the head of
// every batch.
//
// The cutoff is read from the clock ONCE, by the run, and bound into both
// statements: two clock reads could let the delete's cutoff run past the
// watermark's and remove an event the watermark does not cover — a missed gap,
// the worse of the two errors. (The host clock is the real one since Orama
// 0.122.34, rpc.go NowMillis.)
//
// The run's line says the rows, why it stopped, and the bytes it freed: the
// size of the events each batch removes, read before it.
package main

import (
	oh "anchat/serverless/oramahost"
)

const keepMs = int64(7 * 24 * 60 * 60 * 1000)

// batchCTE is the batch: the oldest events older than the cutoff (`?`) whose
// topic has a seq row, `LIMIT ?` of them. Both statements and the size read
// open with it, bound to the same values, inside one commit (the size read
// just before it): the same rows each time.
const batchCTE = `WITH batch AS (
	  SELECT e.topic, e.seq FROM events e
	   WHERE e.server_timestamp < ?
	     AND EXISTS (SELECT 1 FROM event_seq s WHERE s.topic = e.topic)
	   ORDER BY e.server_timestamp, e.topic, e.seq
	   LIMIT ?)
	`

const (
	// The watermark only moves up (MAX with itself).
	advanceWatermarkSQL = batchCTE + `UPDATE event_seq
	   SET pruned_through = MAX(pruned_through,
	         (SELECT MAX(b.seq) FROM batch b WHERE b.topic = event_seq.topic))
	 WHERE topic IN (SELECT topic FROM batch)`

	deleteBelowWatermarkSQL = batchCTE + `DELETE FROM events
	 WHERE topic IN (SELECT topic FROM batch)
	   AND seq <= (SELECT s.pruned_through FROM event_seq s WHERE s.topic = events.topic)`

	// The size of what the two statements above remove (the bytes of its
	// text columns): every event of the batch's topics at or below the
	// watermark the first sets.
	batchBytesSQL = batchCTE + `SELECT COALESCE(SUM(LENGTH(CAST(e.topic AS BLOB)) + LENGTH(CAST(e.type AS BLOB))
	                          + COALESCE(LENGTH(CAST(e.data AS BLOB)), 0)), 0) AS bytes
	 FROM events e
	 JOIN (SELECT topic, MAX(seq) AS top FROM batch GROUP BY topic) t ON t.topic = e.topic
	 WHERE e.seq <= MAX(t.top, (SELECT s.pruned_through FROM event_seq s WHERE s.topic = e.topic))`
)

// pass is the prune's one pass, its cutoff `nowMs` less 7 days.
func pass(nowMs int64) oh.PrunePass {
	return oh.PrunePass{
		Name:    "events",
		Batch:   []string{advanceWatermarkSQL, deleteBelowWatermarkSQL},
		Counted: 1,
		Bytes:   batchBytesSQL,
		Args:    []interface{}{nowMs - keepMs},
	}
}

func main() {
	run := oh.StartPrune("prune-events-log")
	oh.AckPrune("prune-events-log", run.Pass(pass(oh.NowMillis())))
}
