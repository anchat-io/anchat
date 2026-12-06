package oramahost

// THE GROUP LOG'S PRUNE, hourly
// (serverless/triggers.json: group-log-prune), in bounded batches (prune.go).
// It deletes NO log: a live log of any age stays, however long nobody touched
// it, and an ended log (delete, move) keeps its row, its final entry and the
// clear halves of its owner-key changes, which answer every later read
// GLOG_GONE (no group is ever deleted for being idle, and only the
// owner deletes one). What it prunes:
//
//   - a live log's oldest_rev moves up to its newest rekey older than 30 days,
//     and the entries below it go — except the clear half of every root entry
//     and of every admin- or owner-key entry, kept for the log's life, and the
//     whole of the last 16 root entries;
//   - spent tokens after their day + 1, issued counts after their day, taken
//     signatures after 4 minutes, the per-log counts and index puts after
//     their period.
//
// Every entry statement is bound to `g.state = 'live'`: an ended log's final
// entry and owner chain are never touched.

// glogAdvanceOldestSQL moves a live log's oldest_rev to its newest rekey at or
// before the bound day. Args: bound, bound, batch.
const glogAdvanceOldestSQL = `UPDATE group_logs
   SET oldest_rev = (SELECT MAX(e.rev) FROM group_log_entries e
                      WHERE e.log_id = group_logs.log_id AND e.is_rekey = 1 AND e.at_day <= ?)
 WHERE rowid IN (SELECT g.rowid FROM group_logs g
                  WHERE g.state = 'live' AND EXISTS (SELECT 1 FROM group_log_entries e
                         WHERE e.log_id = g.log_id AND e.is_rekey = 1 AND e.at_day <= ? AND e.rev > g.oldest_rev)
                  LIMIT ?)`

// glogPruneEntriesSQL deletes what is below a live log's oldest_rev and not
// kept. Args: batch.
const glogPruneEntriesSQL = `DELETE FROM group_log_entries WHERE rowid IN
   (SELECT e.rowid FROM group_log_entries e JOIN group_logs g ON g.log_id = e.log_id
     WHERE g.state = 'live' AND e.rev < g.oldest_rev AND e.is_root = 0 AND e.is_keychain = 0
     LIMIT ?)`

// glogStripKeptSQL keeps only the clear half of a kept entry below oldest_rev,
// except the last 16 root entries of its log, kept whole. Args: batch.
const glogStripKeptSQL = `UPDATE group_log_entries SET sealed = NULL, removal_sealed = NULL, whole = 0
 WHERE rowid IN
   (SELECT e.rowid FROM group_log_entries e JOIN group_logs g ON g.log_id = e.log_id
     WHERE g.state = 'live' AND e.rev < g.oldest_rev AND e.whole = 1 AND (e.is_root = 1 OR e.is_keychain = 1)
       AND (e.is_root = 0 OR e.rev < COALESCE((SELECT r.rev FROM group_log_entries r
                                                WHERE r.log_id = e.log_id AND r.is_root = 1
                                                ORDER BY r.rev DESC LIMIT 1 OFFSET 15), -1))
     LIMIT ?)`

const (
	glogPruneSpentSQL = `DELETE FROM group_log_spent WHERE rowid IN
   (SELECT rowid FROM group_log_spent WHERE day < ? LIMIT ?)`
	glogPruneIssuedSQL = `DELETE FROM group_log_issued WHERE rowid IN
   (SELECT rowid FROM group_log_issued WHERE key_day < ? LIMIT ?)`
	glogPruneReplaySQL = `DELETE FROM group_log_replay WHERE rowid IN
   (SELECT rowid FROM group_log_replay WHERE at_min < ? LIMIT ?)`
	// owner_min counts a minute, the others a day. Args: minute bound, day bound.
	glogPruneCountersSQL = `DELETE FROM group_log_counters WHERE rowid IN
   (SELECT rowid FROM group_log_counters
     WHERE (kind = 'owner_min' AND period < ?) OR (kind <> 'owner_min' AND period < ?) LIMIT ?)`
	glogPruneIndexPutsSQL = `DELETE FROM group_index_puts WHERE rowid IN
   (SELECT rowid FROM group_index_puts WHERE day < ? LIMIT ?)`
)

// The passes, each its own value (so the server SQL lint reads every
// statement a run hands the prune from the code), in order: oldest_rev before
// the pruning below it.
func glogPassOldestRev(nowMs int64) PrunePass {
	bound := GlogDayOf(nowMs) - GlogPruneAfterDays
	return PrunePass{Name: "oldest_rev", Batch: []string{glogAdvanceOldestSQL}, Args: []interface{}{bound, bound}}
}
func glogPassEntriesPruned(int64) PrunePass {
	return PrunePass{Name: "entries_pruned", Batch: []string{glogPruneEntriesSQL}}
}
func glogPassEntriesStripped(int64) PrunePass {
	return PrunePass{Name: "entries_stripped", Batch: []string{glogStripKeptSQL}}
}
func glogPassSpent(nowMs int64) PrunePass {
	return PrunePass{Name: "spent", Batch: []string{glogPruneSpentSQL}, Args: []interface{}{GlogDayOf(nowMs) - 1}}
}
func glogPassIssued(nowMs int64) PrunePass {
	return PrunePass{Name: "issued", Batch: []string{glogPruneIssuedSQL}, Args: []interface{}{GlogDayOf(nowMs)}}
}
func glogPassReplay(nowMs int64) PrunePass {
	return PrunePass{Name: "replay", Batch: []string{glogPruneReplaySQL}, Args: []interface{}{nowMs/60000 - GlogReplayKeepMin}}
}
func glogPassCounters(nowMs int64) PrunePass {
	return PrunePass{Name: "counters", Batch: []string{glogPruneCountersSQL}, Args: []interface{}{nowMs/60000 - 1, GlogDayOf(nowMs)}}
}
func glogPassIndexPuts(nowMs int64) PrunePass {
	return PrunePass{Name: "index_puts", Batch: []string{glogPruneIndexPutsSQL}, Args: []interface{}{GlogDayOf(nowMs)}}
}

// GlogPrunePasses are the run's passes at nowMs, in the order GlogPrune runs
// them (for the tests).
func GlogPrunePasses(nowMs int64) []PrunePass {
	return []PrunePass{
		glogPassOldestRev(nowMs), glogPassEntriesPruned(nowMs), glogPassEntriesStripped(nowMs),
		glogPassSpent(nowMs), glogPassIssued(nowMs), glogPassReplay(nowMs), glogPassCounters(nowMs),
		glogPassIndexPuts(nowMs),
	}
}

// GlogPrune is group-log-prune's main.
func GlogPrune() {
	const fn = "group-log-prune"
	run := StartPrune(fn)
	// One clock read for the run: every cutoff from the same moment.
	now := NowMillis()
	AckPrune(fn,
		run.Pass(glogPassOldestRev(now)),
		run.Pass(glogPassEntriesPruned(now)),
		run.Pass(glogPassEntriesStripped(now)),
		run.Pass(glogPassSpent(now)),
		run.Pass(glogPassIssued(now)),
		run.Pass(glogPassReplay(now)),
		run.Pass(glogPassCounters(now)),
		run.Pass(glogPassIndexPuts(now)))
}
