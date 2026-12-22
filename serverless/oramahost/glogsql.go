package oramahost

// THE GROUP LOG'S STATEMENTS (migration 0222). Every one is a constant, so
// pnpm db:lint:server prepares each against the schema.
//
// THE COMMIT RULE. A write reads what it judges, then commits ONE transaction
// whose first statement is the guarded change of the log's row: the CAS on the
// head (or on the slot's put count), the set and the state it was judged on,
// the tokens still unspent, the per-log counts still under their bounds — and,
// when all hold, it sets `commit_mark` to a fresh random value. Every other
// statement of the commit runs only `WHERE` the row carries that mark
// (glogLandedSQL): so it lands whole, or nothing of it does, and the first
// statement's rows_affected says which. A write that lost reads again and is
// answered by name (a duplicate is answered its receipt).

// glogLogRow is a log's row.
type glogLogRow struct {
	LogID        string `json:"log_id"`
	State        string `json:"state"`
	GenesisClear string `json:"genesis_clear"`
	GenesisHash  string `json:"genesis_hash"`
	OwnerPub     string `json:"owner_pub"`
	OwnerGen     int64  `json:"owner_gen"`
	AdminPub     string `json:"admin_pub"`
	AdminGen     int64  `json:"admin_gen"`
	TailRev      int64  `json:"tail_rev"`
	TailHash     string `json:"tail_hash"`
	SetGen       int64  `json:"set_gen"`
	OldestRev    int64  `json:"oldest_rev"`
}

const glogLogColumns = `log_id, state, genesis_clear, genesis_hash, owner_pub, owner_gen, admin_pub, admin_gen,
       tail_rev, tail_hash, set_gen, oldest_rev`

// glogLogSQL reads a log's row. Args: log_id.
const glogLogSQL = `SELECT ` + glogLogColumns + ` FROM group_logs WHERE log_id = ?`

// glogEntryAtSQL reads what stands at one rev (the duplicate check). Args:
// log_id, rev.
const glogEntryAtSQL = `SELECT rev, entry_hash, receipt FROM group_log_entries WHERE log_id = ? AND rev = ?`

// glogEntryAt is a row of glogEntryAtSQL.
type glogEntryAt struct {
	Rev       int64  `json:"rev"`
	EntryHash string `json:"entry_hash"`
	Receipt   string `json:"receipt"`
}

// glogTokenInSetSQL: one token of the current set. Args: log_id, token_pub.
const glogTokenInSetSQL = `SELECT token_pub FROM group_log_tokens WHERE log_id = ? AND token_pub = ?`

// glogSpentAnySQL: which of the hashes (a JSON array) are spent. Args: the array.
const glogSpentAnySQL = `SELECT token_hash FROM group_log_spent WHERE token_hash IN (SELECT value FROM json_each(?))`

// glogDayCountsSQL: a log's landed root entries, admin-key rekeys and full
// checkpoints today. Args: log_id, day, day, day.
const glogDayCountsSQL = `SELECT kind, n FROM group_log_counters
 WHERE log_id = ? AND ((kind = 'root_day' AND period = ?) OR (kind = 'admin_day' AND period = ?)
                       OR (kind = 'full_day' AND period = ?))`

// glogOwnerCountsSQL: a log's owner-key calls this minute and today. Args:
// log_id, minute, day.
const glogOwnerCountsSQL = `SELECT kind, n FROM group_log_counters
 WHERE log_id = ? AND ((kind = 'owner_min' AND period = ?) OR (kind = 'owner_day' AND period = ?))`

// glogReplayReadSQL: whether a verified signature was taken. Args: sig_hash.
const glogReplayReadSQL = `SELECT 1 AS taken FROM group_log_replay WHERE sig_hash = ?`

// glogReplayTakeSQL takes a verified owner-key signature while the log's
// owner-call counts are under their bounds; nothing when it was taken before.
// Args: sig_hash, minute, mark, log_id, minute, per-minute cap, log_id, day,
// per-day cap.
const glogReplayTakeSQL = `INSERT INTO group_log_replay (sig_hash, at_min, mark)
 SELECT ?, ?, ?
  WHERE COALESCE((SELECT n FROM group_log_counters WHERE log_id = ? AND kind = 'owner_min' AND period = ?), 0) < ?
    AND COALESCE((SELECT n FROM group_log_counters WHERE log_id = ? AND kind = 'owner_day' AND period = ?), 0) < ?
 ON CONFLICT(sig_hash) DO NOTHING`

// glogReplayTakePlainSQL takes a verified index-key signature (no per-log
// count). Args: sig_hash, minute, mark.
const glogReplayTakePlainSQL = `INSERT INTO group_log_replay (sig_hash, at_min, mark) VALUES (?, ?, ?)
 ON CONFLICT(sig_hash) DO NOTHING`

// glogCounterIfMarkSQL counts one owner-key call, only when this call took its
// signature. Args: log_id, kind, period, sig_hash, mark.
const glogCounterIfMarkSQL = `INSERT INTO group_log_counters (log_id, kind, period, n)
 SELECT ?, ?, ?, 1 WHERE EXISTS (SELECT 1 FROM group_log_replay WHERE sig_hash = ? AND mark = ?)
 ON CONFLICT(log_id, kind, period) DO UPDATE SET n = n + 1`

// glogReplayPruneSQL drops a batch of taken signatures older than the bound.
// Args: the minute bound, the batch size.
const glogReplayPruneSQL = `DELETE FROM group_log_replay WHERE rowid IN
   (SELECT rowid FROM group_log_replay WHERE at_min < ? LIMIT ?)`

const glogReplayPruneBatch = 64

// glogLastSeenSQL moves a log's last-seen day (recorded, never acted on:
// no group is deleted for being idle). Args: day,
// log_id, day.
const glogLastSeenSQL = `UPDATE group_logs SET last_seen_day = ? WHERE log_id = ? AND last_seen_day < ?`

// glogLandedSQL is the guard of every statement after a commit's first: the
// log's row carries this commit's mark. Args: log_id, mark.
const glogLandedSQL = `EXISTS (SELECT 1 FROM group_logs WHERE log_id = ? AND commit_mark = ?)`

// --- an append's commit -----------------------------------------------------

// glogAppendHeadSQL is an append's first statement: the head moved, with every
// key and state change the entry's clear ops make, where the head, the state,
// the token (when one signed), the unspent tokens and the counts still hold.
// Args: tail_rev, tail_hash, set_gen, admin_pub, admin_gen, owner_pub,
// owner_gen, state, final_day, mark, day; log_id, old tail_rev, old tail_hash;
// token check, log_id, token_pub; spent hashes (JSON array); root check, log_id, day, root cap; admin check, log_id, day, admin cap; full
// check, log_id, day, full cap.
const glogAppendHeadSQL = `UPDATE group_logs
   SET tail_rev = ?, tail_hash = ?, set_gen = ?, admin_pub = ?, admin_gen = ?, owner_pub = ?, owner_gen = ?,
       state = ?, final_day = ?, commit_mark = ?, last_seen_day = ?
 WHERE log_id = ? AND state = 'live' AND tail_rev = ? AND tail_hash = ?
   AND (? = 0 OR EXISTS (SELECT 1 FROM group_log_tokens WHERE log_id = ? AND token_pub = ?))
   AND NOT EXISTS (SELECT 1 FROM group_log_spent WHERE token_hash IN (SELECT value FROM json_each(?)))
   AND (? = 0 OR COALESCE((SELECT n FROM group_log_counters WHERE log_id = ? AND kind = 'root_day' AND period = ?), 0) < ?)
   AND (? = 0 OR COALESCE((SELECT n FROM group_log_counters WHERE log_id = ? AND kind = 'admin_day' AND period = ?), 0) < ?)
   AND (? = 0 OR COALESCE((SELECT n FROM group_log_counters WHERE log_id = ? AND kind = 'full_day' AND period = ?), 0) < ?)`

// glogEntryInsertSQL writes the entry, landed. Args: log_id, rev, clear,
// sealed, removal_sealed, prev_hash, entry_hash, sealed_hash, removal_hash,
// token_pub, sig_token, receipt, size, clear_size, has_removal, is_rekey,
// is_root, is_keychain, is_owner_change, at_day; log_id, mark.
// is_owner_change (migration 0242): the clear changes the owner key (genesis
// included), what an ended log keeps (glogFinalEntriesSQL).
const glogEntryInsertSQL = `INSERT INTO group_log_entries (log_id, rev, clear, sealed, removal_sealed, prev_hash, entry_hash,
       sealed_hash, removal_hash, token_pub, sig_token, receipt, size, clear_size, has_removal, is_rekey,
       is_root, is_keychain, is_owner_change, whole, at_day)
 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?
  WHERE ` + glogLandedSQL

// glogSpendSQL spends the tokens that paid, landed. Args: day, the hashes (a
// JSON array), log_id, mark.
const glogSpendSQL = `INSERT INTO group_log_spent (token_hash, day)
 SELECT value, ? FROM json_each(?) WHERE ` + glogLandedSQL + `
 ON CONFLICT(token_hash) DO NOTHING`

// glogCountLandedSQL counts a landed root entry, admin-key rekey or full
// checkpoint. Args: log_id, kind, period, log_id, mark.
const glogCountLandedSQL = `INSERT INTO group_log_counters (log_id, kind, period, n)
 SELECT ?, ?, ?, 1 WHERE ` + glogLandedSQL + `
 ON CONFLICT(log_id, kind, period) DO UPDATE SET n = n + 1`

// A rekey: the slots move to the previous generation (dropping the one
// before), the set is replaced whole, and boxes older than the previous
// generation go. Args of each: log_id, then log_id, mark.
const (
	glogSlotsPrevClearSQL = `DELETE FROM group_log_slots_prev WHERE log_id = ? AND ` + glogLandedSQL
	glogSlotsToPrevSQL    = `INSERT INTO group_log_slots_prev (log_id, token_pub, set_gen, blob, put_count, blob_hash, receipt, at_day)
 SELECT log_id, token_pub, set_gen, blob, put_count, blob_hash, receipt, at_day FROM group_log_slots
  WHERE log_id = ? AND ` + glogLandedSQL
	glogSlotsClearSQL  = `DELETE FROM group_log_slots WHERE log_id = ? AND ` + glogLandedSQL
	glogTokensClearSQL = `DELETE FROM group_log_tokens WHERE log_id = ? AND ` + glogLandedSQL
)

// glogTokensInsertSQL writes the new set. Args: log_id, set_gen, the tokens (a
// JSON array), log_id, mark.
const glogTokensInsertSQL = `INSERT INTO group_log_tokens (log_id, token_pub, set_gen)
 SELECT ?, value, ? FROM json_each(?) WHERE ` + glogLandedSQL

// glogBoxesAgeSQL drops boxes older than the previous generation. Args:
// log_id, the oldest generation kept, log_id, mark.
const glogBoxesAgeSQL = `DELETE FROM group_log_boxes WHERE log_id = ? AND set_gen < ? AND ` + glogLandedSQL

// glogTokenDropSQL is `ends_self`: the appending token leaves the set. Args:
// log_id, token_pub, log_id, mark.
const glogTokenDropSQL = `DELETE FROM group_log_tokens WHERE log_id = ? AND token_pub = ? AND ` + glogLandedSQL

// A final entry (delete or move): everything but the final entry and the
// owner-key chain goes; the log's row stays, answering GLOG_GONE with the final
// entry and that chain to every later read (glogLogStands). The owner-change
// entries (migration 0242) keep their clear half only, as the prune strips a
// kept entry (glogStripKeptSQL): a member whose tail is before a transfer walks
// them from the owner key it holds to the one that signed the final. Args of glogFinalEntriesSQL and glogFinalStripChainSQL: log_id,
// the final rev, log_id, mark; of the others: log_id, log_id, mark.
const (
	glogFinalEntriesSQL    = `DELETE FROM group_log_entries WHERE log_id = ? AND rev <> ? AND is_owner_change = 0 AND ` + glogLandedSQL
	glogFinalStripChainSQL = `UPDATE group_log_entries SET sealed = NULL, removal_sealed = NULL, whole = 0
 WHERE log_id = ? AND rev <> ? AND is_owner_change = 1 AND ` + glogLandedSQL
	glogFinalTokensSQL    = `DELETE FROM group_log_tokens WHERE log_id = ? AND ` + glogLandedSQL
	glogFinalSlotsSQL     = `DELETE FROM group_log_slots WHERE log_id = ? AND ` + glogLandedSQL
	glogFinalSlotsPrevSQL = `DELETE FROM group_log_slots_prev WHERE log_id = ? AND ` + glogLandedSQL
	glogFinalBoxesSQL     = `DELETE FROM group_log_boxes WHERE log_id = ? AND ` + glogLandedSQL
)

// --- a create's commit --------------------------------------------------------

// glogCreateSQL writes a new log's row, where none stands and the tokens are
// unspent. Args: log_id, genesis_clear, genesis_hash, owner_pub,
// admin_pub, tail_hash, mark, day, day; the spent hashes (a JSON array).
const glogCreateSQL = `INSERT INTO group_logs (log_id, genesis_clear, genesis_hash, owner_pub, owner_gen, admin_pub,
       admin_gen, tail_rev, tail_hash, set_gen, oldest_rev, state, final_day, commit_mark, last_seen_day, created_day)
 SELECT ?, ?, ?, ?, 0, ?, 0, 0, ?, 0, 0, 'live', NULL, ?, ?, ?
  WHERE NOT EXISTS (SELECT 1 FROM group_log_spent WHERE token_hash IN (SELECT value FROM json_each(?)))
 ON CONFLICT(log_id) DO NOTHING`

// --- refusal charges ------------------------------------------------------------

// glogChargeOneSQL spends one token of a refused call (a refusal after
// the token check spends one). Args: token_hash, day.
const glogChargeOneSQL = `INSERT INTO group_log_spent (token_hash, day) VALUES (?, ?) ON CONFLICT(token_hash) DO NOTHING`

// glogCountRefusedSQL counts a refused admin-key rekey whose admin signature
// verified. Args: log_id, period.
const glogCountRefusedSQL = `INSERT INTO group_log_counters (log_id, kind, period, n) VALUES (?, 'admin_day', ?, 1)
 ON CONFLICT(log_id, kind, period) DO UPDATE SET n = n + 1`

// --- slots -------------------------------------------------------------------------

// glogSlotSQL reads one token's slot of the current generation. Args: log_id,
// token_pub.
const glogSlotSQL = `SELECT put_count, blob_hash, receipt, set_gen FROM group_log_slots WHERE log_id = ? AND token_pub = ?`

// glogSlotRow is a row of glogSlotSQL.
type glogSlotRow struct {
	PutCount int64  `json:"put_count"`
	BlobHash string `json:"blob_hash"`
	Receipt  string `json:"receipt"`
	SetGen   int64  `json:"set_gen"`
}

// glogSlotHeadSQL is a slot put's first statement: the log live at the set
// generation, the token in the set, the put count as expected, the token
// unspent. Args: mark, day; log_id, set_gen, log_id, token_pub, log_id,
// token_pub, expected put count, spent hashes (a JSON array).
const glogSlotHeadSQL = `UPDATE group_logs SET commit_mark = ?, last_seen_day = ?
 WHERE log_id = ? AND state = 'live' AND set_gen = ?
   AND EXISTS (SELECT 1 FROM group_log_tokens WHERE log_id = ? AND token_pub = ?)
   AND COALESCE((SELECT put_count FROM group_log_slots WHERE log_id = ? AND token_pub = ?), 0) = ?
   AND NOT EXISTS (SELECT 1 FROM group_log_spent WHERE token_hash IN (SELECT value FROM json_each(?)))`

// glogSlotPutSQL writes the slot, landed. Args: log_id, token_pub, set_gen,
// blob, put_count, blob_hash, receipt, at_day, log_id, mark.
const glogSlotPutSQL = `INSERT INTO group_log_slots (log_id, token_pub, set_gen, blob, put_count, blob_hash, receipt, at_day)
 SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ` + glogLandedSQL + `
 ON CONFLICT(log_id, token_pub) DO UPDATE SET set_gen = excluded.set_gen, blob = excluded.blob,
   put_count = excluded.put_count, blob_hash = excluded.blob_hash, receipt = excluded.receipt, at_day = excluded.at_day`

// glogSlotIndexSQL / glogSlotPrevIndexSQL: both generations' index.
// Args: log_id.
const (
	glogSlotIndexSQL = `SELECT token_pub, set_gen, put_count, blob_hash, receipt FROM group_log_slots
 WHERE log_id = ? ORDER BY token_pub`
	glogSlotPrevIndexSQL = `SELECT token_pub, set_gen, put_count, blob_hash, receipt FROM group_log_slots_prev
 WHERE log_id = ? ORDER BY token_pub`
)

// glogSlotGetSQL: the blobs named, from either generation. Args: log_id, the
// hashes (a JSON array), log_id, the hashes.
const glogSlotGetSQL = `SELECT token_pub, set_gen, put_count, blob_hash, blob FROM group_log_slots
 WHERE log_id = ? AND blob_hash IN (SELECT value FROM json_each(?))
 UNION ALL
 SELECT token_pub, set_gen, put_count, blob_hash, blob FROM group_log_slots_prev
 WHERE log_id = ? AND blob_hash IN (SELECT value FROM json_each(?))`

// --- boxes -------------------------------------------------------------------------

// glogBoxHeldSQL: the box, if it stands; glogBoxesCountSQL: how many boxes
// the generation holds. Args: log_id, box_id; log_id, set_gen.
const (
	glogBoxHeldSQL    = `SELECT box_id, set_gen FROM group_log_boxes WHERE log_id = ? AND box_id = ?`
	glogBoxesCountSQL = `SELECT COUNT(*) AS n FROM group_log_boxes WHERE log_id = ? AND set_gen = ?`
)

// glogBoxHeadSQL is a box put's first statement. Args: mark, day; log_id,
// set_gen, log_id, token_pub, spent hashes (a JSON array), log_id, set_gen,
// 1 (the box), cap.
const glogBoxHeadSQL = `UPDATE group_logs SET commit_mark = ?, last_seen_day = ?
 WHERE log_id = ? AND state = 'live' AND set_gen = ?
   AND EXISTS (SELECT 1 FROM group_log_tokens WHERE log_id = ? AND token_pub = ?)
   AND NOT EXISTS (SELECT 1 FROM group_log_spent WHERE token_hash IN (SELECT value FROM json_each(?)))
   AND (SELECT COUNT(*) FROM group_log_boxes WHERE log_id = ? AND set_gen = ?) + ? <= ?`

// glogBoxPutSQL writes the box, landed. Args: log_id, set_gen, box_id, blob,
// size, at_day, log_id, mark.
const glogBoxPutSQL = `INSERT INTO group_log_boxes (log_id, set_gen, box_id, blob, size, at_day)
 SELECT ?, ?, ?, ?, ?, ? WHERE ` + glogLandedSQL + `
 ON CONFLICT(log_id, box_id) DO NOTHING`

// glogChangeMarkSQL reads the log row's commit mark, the FIRST statement of a
// read's own batch (glogChangeMarkOf). Args: log_id.
const glogChangeMarkSQL = `SELECT commit_mark FROM group_logs WHERE log_id = ?`

// glogBoxIndexSQL: a page of the index, after an id. Args: log_id, after, limit.
const glogBoxIndexSQL = `SELECT box_id, set_gen, size AS bytes FROM group_log_boxes WHERE log_id = ? AND box_id > ?
 ORDER BY box_id LIMIT ?`

// glogBoxGetSQL: the boxes named. Args: log_id, ids (a JSON array).
const glogBoxGetSQL = `SELECT box_id, set_gen, blob FROM group_log_boxes WHERE log_id = ? AND box_id IN (SELECT value FROM json_each(?))`

// --- reads ---------------------------------------------------------------------------

// glogSpendReadSQL spends a read token (one per call). Args: token_hash, day.
const glogSpendReadSQL = `INSERT INTO group_log_spent (token_hash, day) VALUES (?, ?) ON CONFLICT(token_hash) DO NOTHING`

// glogEntryColumns are what a read serves of an entry.
const glogEntryColumns = `e.rev, e.prev_hash, e.entry_hash, e.clear, e.sealed, e.removal_sealed, e.sealed_hash,
       e.removal_hash, e.token_pub, e.sig_token, e.receipt, e.at_day, e.whole, e.has_removal`

// glogPageSQL: a page of entries from a rev, up to a byte bound beyond the
// first whole entry. Args: log_id, from_rev, log_id, byte bound, limit.
const glogPageSQL = `SELECT ` + glogEntryColumns + `
  FROM group_log_entries e
  JOIN (SELECT rev, SUM(size) OVER (ORDER BY rev) AS run, ROW_NUMBER() OVER (ORDER BY rev) AS n
          FROM group_log_entries WHERE log_id = ? AND rev >= ?) w ON w.rev = e.rev
 WHERE e.log_id = ? AND (w.n = 1 OR w.run <= ?)
 ORDER BY e.rev LIMIT ?`

// glogKeptColumns are what a kept clear serves (the client's GlogKeptClear).
const glogKeptColumns = `e.rev, e.prev_hash, e.entry_hash, e.clear, e.sealed_hash, e.removal_hash, e.receipt, e.at_day`

// glogKeptPageSQL: the kept clears (genesis, root entries, admin- and
// owner-key entries) from a rev, up to a byte bound of clear beyond the
// first. Args: log_id, from, log_id, byte bound, limit.
const glogKeptPageSQL = `SELECT ` + glogKeptColumns + `
  FROM group_log_entries e
  JOIN (SELECT rev, SUM(clear_size) OVER (ORDER BY rev) AS run, ROW_NUMBER() OVER (ORDER BY rev) AS n
          FROM group_log_entries WHERE log_id = ? AND rev >= ? AND (is_root = 1 OR is_keychain = 1)) w ON w.rev = e.rev
 WHERE e.log_id = ? AND (w.n = 1 OR w.run <= ?)
 ORDER BY e.rev LIMIT ?`

// glogKeptMoreSQL: whether a kept entry stands after a rev. Args: log_id, rev.
const glogKeptMoreSQL = `SELECT EXISTS (SELECT 1 FROM group_log_entries
  WHERE log_id = ? AND rev > ? AND (is_root = 1 OR is_keychain = 1)) AS more`

// glogGenesisRowSQL: entry 0, kept for the log's life (a root entry), served
// as a kept clear with every read. Args: log_id.
const glogGenesisRowSQL = `SELECT ` + glogKeptColumns + `
  FROM group_log_entries e WHERE e.log_id = ? AND e.rev = 0`

// glogFinalEntrySQL: the final entry of a gone log (its highest rev: what the
// final kept besides it is the owner chain, below it). Args: log_id.
const glogFinalEntrySQL = `SELECT ` + glogEntryColumns + `
  FROM group_log_entries e WHERE e.log_id = ? ORDER BY e.rev DESC LIMIT 1`

// glogOwnerChainSQL: the owner-key chain a gone log kept, as kept clears: its
// owner-change entries after genesis and below the final (the log's highest
// rev), in rev order, one more than the cap so a chain past it is seen
// (glogLogStands). Read in the batch that reads the final. Args: log_id,
// log_id, the cap + 1.
const glogOwnerChainSQL = `SELECT ` + glogKeptColumns + `
  FROM group_log_entries e
 WHERE e.log_id = ? AND e.is_owner_change = 1 AND e.rev > 0
   AND e.rev < (SELECT MAX(m.rev) FROM group_log_entries m WHERE m.log_id = ?)
 ORDER BY e.rev LIMIT ?`

// GlogOwnerChainMax bounds the owner chain a GLOG_GONE carries (owner changes
// are rare: a rotation, a transfer, an owner's rejoin). A chain past it is
// GLOG_INTERNAL {owner_chain_too_long}, never a chain cut short.
const GlogOwnerChainMax = 64

// glogEntryRow is a row of the page reads.
type glogEntryRow struct {
	Rev           int64   `json:"rev"`
	PrevHash      string  `json:"prev_hash"`
	EntryHash     string  `json:"entry_hash"`
	Clear         string  `json:"clear"`
	Sealed        *string `json:"sealed"`
	RemovalSealed *string `json:"removal_sealed"`
	SealedHash    string  `json:"sealed_hash"`
	RemovalHash   string  `json:"removal_hash"`
	TokenPub      *string `json:"token_pub"`
	SigToken      *string `json:"sig_token"`
	Receipt       string  `json:"receipt"`
	AtDay         int64   `json:"at_day"`
	Whole         int64   `json:"whole"`
	HasRemoval    int64   `json:"has_removal"`
}

// answer is the entry as a read serves it: absent fields omitted; `whole`
// false when only the clear half is kept (sealed and removal_sealed pruned:
// the client's GlogKeptClear, checked by its sealed_hash and removal_hash),
// and `has_removal` saying whether it carried one.
func (r glogEntryRow) answer() map[string]interface{} {
	out := map[string]interface{}{
		"rev": r.Rev, "prev_hash": r.PrevHash, "entry_hash": r.EntryHash, "clear": r.Clear,
		"sealed_hash": r.SealedHash, "removal_hash": r.RemovalHash,
		"receipt": r.Receipt, "at_day": r.AtDay, "whole": r.Whole == 1, "has_removal": r.HasRemoval == 1,
	}
	for k, v := range map[string]*string{
		"sealed": r.Sealed, "removal_sealed": r.RemovalSealed, "token_pub": r.TokenPub, "sig_token": r.SigToken,
	} {
		if v != nil {
			out[k] = *v
		}
	}
	return out
}

// keptAnswer is a kept clear as a read serves it: the clear, the hashes of its
// other halves, the receipt (the client's GlogKeptClear).
func (r glogEntryRow) keptAnswer() map[string]interface{} {
	return map[string]interface{}{
		"rev": r.Rev, "prev_hash": r.PrevHash, "entry_hash": r.EntryHash, "clear": r.Clear,
		"sealed_hash": r.SealedHash, "removal_hash": r.RemovalHash, "receipt": r.Receipt, "at_day": r.AtDay,
	}
}
