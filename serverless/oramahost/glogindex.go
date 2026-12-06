package oramahost

// THE GROUP INDEX: an account's list of its private groups'
// log ids, sealed to a key only its recovery words open, so a phone that lost
// everything finds its groups again.
//
//   - group-index-put (router: session-bound, finished account, NOT open to
//     pending devices): one opaque entry, or none (the claim alone: the pin an
//     account puts when its words first derive the index). The first put pins the index to the
//     account, proving it holds the index key (`index_sign_pub` hashes to the
//     index id, and its signature over "anchat-glog-index-claim-v1" ‖ account
//     id). At most 256 entries per index and 16 puts a day per account. No
//     session removes an entry (no tombstones).
//   - group-index-get (public): a page of entries, to a signature by the index
//     key over (index id, page, minute, counter), with the owner calls' replay
//     table: GLOG_CLOCK, GLOG_REPLAY.
//   - group-index-prune (public): deletes named entries, to a signature by the
//     index key over (index id, the entry ids, minute, counter), the same
//     replay table. The only way an entry leaves (the words prune, never a
//     session); the index's count is what it then holds.

const (
	GlogIndexMaxEntries  = 256
	GlogIndexPutsPerDay  = 16
	GlogIndexEntryMax    = 4 << 10
	GlogIndexPage        = 64
	GroupIndexFull       = "GROUP_INDEX_FULL"
	GroupIndexUnknown    = "GROUP_INDEX_UNKNOWN"
	ReasonIndexPinned    = "index_pinned"
	ReasonIndexClaim     = "index_claim"
	ReasonIndexPutBudget = "index_puts"
)

// glogIndexPinSQL reads an index's pin. Args: index_id.
const glogIndexPinSQL = `SELECT user_id, index_sign_pub FROM group_index_pins WHERE index_id = ?`

type glogIndexPin struct {
	UserID       string `json:"user_id"`
	IndexSignPub string `json:"index_sign_pub"`
}

// glogIndexFactsSQL: the index's entry count, whether this entry stands, and
// the account's puts today. Args: index_id, index_id, entry_id, user_id, day.
const glogIndexFactsSQL = `SELECT (SELECT COUNT(*) FROM group_index WHERE index_id = ?) AS entries,
       EXISTS (SELECT 1 FROM group_index WHERE index_id = ? AND entry_id = ?) AS present,
       COALESCE((SELECT puts FROM group_index_puts WHERE user_id = ? AND day = ?), 0) AS puts`

type glogIndexFacts struct {
	Entries int64 `json:"entries"`
	Present int64 `json:"present"`
	Puts    int64 `json:"puts"`
}

// glogIndexPinInsertSQL pins an index at its first put. Args: index_id,
// user_id, index_sign_pub, day.
const glogIndexPinInsertSQL = `INSERT INTO group_index_pins (index_id, user_id, index_sign_pub, created_day) VALUES (?, ?, ?, ?)
 ON CONFLICT(index_id) DO NOTHING`

// glogIndexPinBudgetedSQL pins an index (the claim alone) only while the caller's day's puts
// are below the bound. Args: index_id, user_id, index_sign_pub, day; user_id, day, cap.
const glogIndexPinBudgetedSQL = `INSERT INTO group_index_pins (index_id, user_id, index_sign_pub, created_day)
 SELECT ?, ?, ?, ?
  WHERE COALESCE((SELECT puts FROM group_index_puts WHERE user_id = ? AND day = ?), 0) < ?
 ON CONFLICT(index_id) DO NOTHING`

// glogIndexPinCountSQL counts a new pin as one of the day's puts, only when the statement
// before it in this commit wrote the pin (`changes()`, the same connection and transaction).
// Args: user_id, day; index_id, user_id, day.
const glogIndexPinCountSQL = `INSERT INTO group_index_puts (user_id, day, puts)
 SELECT ?, ?, 1 WHERE changes() = 1
   AND EXISTS (SELECT 1 FROM group_index_pins WHERE index_id = ? AND user_id = ? AND created_day = ?)
 ON CONFLICT(user_id, day) DO UPDATE SET puts = puts + 1`

// glogIndexPutSQL writes an entry where the index is the caller's, under its
// bounds, and the entry new. Args: index_id, entry_id, blob, mark, day;
// index_id, user_id; index_id, cap; user_id, day, puts cap; index_id, entry_id.
const glogIndexPutSQL = `INSERT INTO group_index (index_id, entry_id, blob, mark, at_day)
 SELECT ?, ?, ?, ?, ?
  WHERE EXISTS (SELECT 1 FROM group_index_pins WHERE index_id = ? AND user_id = ?)
    AND (SELECT COUNT(*) FROM group_index WHERE index_id = ?) < ?
    AND COALESCE((SELECT puts FROM group_index_puts WHERE user_id = ? AND day = ?), 0) < ?
    AND NOT EXISTS (SELECT 1 FROM group_index WHERE index_id = ? AND entry_id = ?)`

// glogIndexCountSQL counts the put, only when this put wrote its entry. Args:
// user_id, day, index_id, entry_id, mark.
const glogIndexCountSQL = `INSERT INTO group_index_puts (user_id, day, puts)
 SELECT ?, ?, 1 WHERE EXISTS (SELECT 1 FROM group_index WHERE index_id = ? AND entry_id = ? AND mark = ?)
 ON CONFLICT(user_id, day) DO UPDATE SET puts = puts + 1`

// glogIndexPageSQL: a page of an index, with its count. Args: index_id, limit,
// offset; index_id.
const (
	glogIndexPageSQL  = `SELECT entry_id, blob, at_day FROM group_index WHERE index_id = ? ORDER BY entry_id LIMIT ? OFFSET ?`
	glogIndexCountAll = `SELECT COUNT(*) AS n FROM group_index WHERE index_id = ?`
)

// GlogIndexPutRequest is group-index-put's request.
type GlogIndexPutRequest struct {
	IndexID      string `json:"index_id"`
	Entry        string `json:"entry"`
	IndexSignPub string `json:"index_sign_pub"`
	ClaimSig     string `json:"claim_sig"`
}

// GlogIndexPut is group-index-put's rules, for the finished caller its main
// has asked for (finished_sites_test reads that ask in the function).
func GlogIndexPut(caller string, req GlogIndexPutRequest) {
	const fn = "group-index-put"
	if _, ok := GlogHex32(req.IndexID); !ok {
		AckReason("VALIDATION_FAILED", "index_id", false, nil)
		return
	}
	// No entry: the claim alone. An account pins its index when its recovery
	// words first derive it, so a read answering GROUP_INDEX_UNKNOWN means "this account
	// never had an index", never "its first entry was still owed".
	claimOnly := req.Entry == ""
	var entry []byte
	if !claimOnly {
		var ok bool
		if entry, ok = glogB64(req.Entry, GlogIndexEntryMax); !ok {
			AckReason("VALIDATION_FAILED", "entry", false, nil)
			return
		}
	}
	entryID := glogHex(glogH(entry))
	day := GlogDayOf(NowMillis())
	var pins []glogIndexPin
	var facts []glogIndexFacts
	if err := DBQueryBatchInto([]DBOp{
		Query(glogIndexPinSQL, req.IndexID),
		Query(glogIndexFactsSQL, req.IndexID, req.IndexID, entryID, caller, day),
	}, []interface{}{&pins, &facts}); err != nil {
		AckDBError(fn+": step:read", err)
		return
	}
	if len(facts) != 1 {
		// One row of scalars always answers: anything else is a read that did
		// not, before anything was written.
		LogError(fn + ": step:read malformed facts")
		glogAckInternal(GlogInternalIndexFacts, "the index could not be read", true)
		return
	}
	var ops []DBOp
	if len(pins) == 0 {
		pub, ok := GlogHex32(req.IndexSignPub)
		if !ok || !GlogValidPublicKey(pub) || glogHex(glogH(pub)) != req.IndexID {
			AckReason("VALIDATION_FAILED", "index_sign_pub", false, nil)
			return
		}
		sig, ok := glogSig(req.ClaimSig)
		if !ok {
			AckReason("VALIDATION_FAILED", "claim_sig", false, nil)
			return
		}
		if !VerifyEd25519Strict(sig, GlogIndexClaimMsg(caller), pub) {
			AckReason("AUTH_FORBIDDEN", ReasonIndexClaim, false, nil)
			return
		}
		ops = append(ops, Exec(glogIndexPinInsertSQL, req.IndexID, caller, req.IndexSignPub, day))
	} else if pins[0].UserID != caller {
		AckReason("AUTH_FORBIDDEN", ReasonIndexPinned, false, nil)
		return
	}
	if claimOnly {
		// The pin and nothing else. An index already pinned to the caller is answered as
		// pinned, with nothing written; a NEW pin is a put of the day's budget (unmetered, a session could pin fresh index ids without bound).
		if len(ops) == 0 {
			AckOk(map[string]interface{}{"pinned": true})
			return
		}
		limited := func() {
			AckErrorWithDetails("RATE_LIMITED", "the day's index puts are spent", true,
				map[string]interface{}{"reason": ReasonIndexPutBudget, "retry_after": SecondsToNextUTCDay(NowMillis())})
		}
		if facts[0].Puts >= GlogIndexPutsPerDay {
			limited()
			return
		}
		// The budget is judged IN the commit: the pin is written only while the
		// day's puts are below the bound, and counted only when this commit wrote it — two pins
		// racing at the last put cannot both land.
		// MUTATION: the checked-then-written pin — concurrent pins overshoot the day's bound.
		res, err := DBTransaction([]DBOp{
			Exec(glogIndexPinBudgetedSQL, req.IndexID, caller, req.IndexSignPub, day,
				caller, day, GlogIndexPutsPerDay),
			Exec(glogIndexPinCountSQL, caller, day, req.IndexID, caller, day),
		})
		if err != nil {
			AckDBError(fn+": step:pin", err)
			return
		}
		if res.At(0).RowsAffected != 1 {
			limited()
			return
		}
		AckOk(map[string]interface{}{"pinned": true})
		return
	}
	f := facts[0]
	if f.Present == 1 {
		AckOk(map[string]interface{}{"entry_id": entryID, "duplicate": true})
		return
	}
	if f.Entries >= GlogIndexMaxEntries {
		AckError(GroupIndexFull, "the index holds its most entries", false)
		return
	}
	if f.Puts >= GlogIndexPutsPerDay {
		AckErrorWithDetails("RATE_LIMITED", "the day's index puts are spent", true,
			map[string]interface{}{"reason": ReasonIndexPutBudget, "retry_after": SecondsToNextUTCDay(NowMillis())})
		return
	}
	mark, ok := glogMarkOrFail(fn)
	if !ok {
		return
	}
	ops = append(ops,
		Exec(glogIndexPutSQL, req.IndexID, entryID, req.Entry, mark, day,
			req.IndexID, caller, req.IndexID, GlogIndexMaxEntries, caller, day, GlogIndexPutsPerDay, req.IndexID, entryID),
		Exec(glogIndexCountSQL, caller, day, req.IndexID, entryID, mark))
	res, err := DBTransaction(ops)
	if err != nil {
		AckDBError(fn+": step:commit", err)
		return
	}
	if res.At(len(ops)-2).RowsAffected != 1 {
		// Raced: another put of this entry, or of another, filled a bound. The
		// entry was not written (a first put's pin may stand: it is the
		// caller's own, and a retry finds it); a retry is judged afresh.
		LogError(fn + ": step:commit raced")
		glogAckInternal(GlogInternalRaced, "the put raced and was not committed", true)
		return
	}
	AckOk(map[string]interface{}{"entry_id": entryID})
}

type GlogIndexGetRequest struct {
	IndexID string `json:"index_id"`
	Page    *int64 `json:"page"`
	Minute  *int64 `json:"minute"`
	Counter *int64 `json:"counter"`
	Sig     string `json:"sig"`
}

type glogIndexEntryRow struct {
	EntryID string `json:"entry_id"`
	Blob    string `json:"blob"`
	AtDay   int64  `json:"at_day"`
}

// GlogIndexGet is group-index-get's main (public).
func GlogIndexGet(req GlogIndexGetRequest) {
	const fn = "group-index-get"
	indexID, ok := GlogHex32(req.IndexID)
	if !ok {
		AckReason("VALIDATION_FAILED", "index_id", false, nil)
		return
	}
	if req.Page == nil || *req.Page < 0 || *req.Page >= GlogIndexMaxEntries/GlogIndexPage+1 {
		AckReason("VALIDATION_FAILED", "page", false, nil)
		return
	}
	call, ok := parseGlogOwnerCall(&GlogOwnerCall{Minute: req.Minute, Counter: req.Counter, Sig: req.Sig})
	if !ok {
		AckReason("VALIDATION_FAILED", "sig", false, nil)
		return
	}
	nowMs := NowMillis()
	if !glogClockHolds(call.minute, nowMs) {
		return
	}
	var pins []glogIndexPin
	if err := DBQueryBatchInto([]DBOp{Query(glogIndexPinSQL, req.IndexID)}, []interface{}{&pins}); err != nil {
		AckDBError(fn+": step:pin", err)
		return
	}
	if len(pins) == 0 {
		// Never put to: the index id is H(index_sign_pub), known to the words'
		// holder alone, so saying so tells nobody else anything.
		AckError(GroupIndexUnknown, "no entry was ever put to this index", false)
		return
	}
	page := *req.Page
	if !glogVerify(pins[0].IndexSignPub, GlogIndexReadMsg(indexID, page, call.minute, call.counter), call.sig) {
		AckError(GlogBadSignature, "the index key did not sign this read", false)
		return
	}
	mark, ok := glogMarkOrFail(fn)
	if !ok {
		return
	}
	nowMin := nowMs / 60000
	sigHash := glogSigHash(call.sig)
	res, err := DBTransaction([]DBOp{
		Exec(glogReplayTakePlainSQL, sigHash, nowMin, mark),
		Exec(glogReplayPruneSQL, nowMin-GlogReplayKeepMin, glogReplayPruneBatch),
	})
	if err != nil {
		AckDBError(fn+": step:take", err)
		return
	}
	if res.At(0).RowsAffected != 1 {
		AckError(GlogReplay, "this signed read was already taken", true)
		return
	}
	var rows []glogIndexEntryRow
	var count []struct {
		N int64 `json:"n"`
	}
	if err := DBQueryBatchInto([]DBOp{
		Query(glogIndexPageSQL, req.IndexID, GlogIndexPage, page*GlogIndexPage),
		Query(glogIndexCountAll, req.IndexID),
	}, []interface{}{&rows, &count}); err != nil {
		AckDBError(fn+": step:page", err)
		return
	}
	total := int64(0)
	if len(count) > 0 {
		total = count[0].N
	}
	if rows == nil {
		rows = []glogIndexEntryRow{}
	}
	AckOk(map[string]interface{}{"entries": rows, "count": total, "more": (page+1)*GlogIndexPage < total})
}

// --- group-index-prune ---------------------------------------------------------

// glogIndexPruneSQL deletes the named entries of an index, only when this call
// took its signature (the replay row carries its mark). Args: index_id, the
// entry ids (a JSON array), sig_hash, mark.
const glogIndexPruneSQL = `DELETE FROM group_index
 WHERE index_id = ? AND entry_id IN (SELECT value FROM json_each(?))
   AND EXISTS (SELECT 1 FROM group_log_replay WHERE sig_hash = ? AND mark = ?)`

// GlogIndexPruneRequest is group-index-prune's request.
type GlogIndexPruneRequest struct {
	IndexID  string   `json:"index_id"`
	EntryIDs []string `json:"entry_ids"`
	Minute   *int64   `json:"minute"`
	Counter  *int64   `json:"counter"`
	Sig      string   `json:"sig"`
}

// GlogIndexPrune is group-index-prune's main (public): the entries named (1 to
// 256 distinct ids, each the hash of its entry) leave the index, to a signature
// by the index key over GlogIndexPruneMsg, within a minute of the server's
// clock, taken once (GLOG_CLOCK, GLOG_REPLAY, judged before anything is
// deleted; the signature is taken in the commit that deletes). An id the index
// does not hold is no refusal: `deleted` says how many went, `count` what the
// index then holds. GROUP_INDEX_UNKNOWN: never put to; GLOG_BAD_SIGNATURE:
// another key.
func GlogIndexPrune(req GlogIndexPruneRequest) {
	const fn = "group-index-prune"
	indexID, ok := GlogHex32(req.IndexID)
	if !ok {
		AckReason("VALIDATION_FAILED", "index_id", false, nil)
		return
	}
	ids, ok := glogHexList(req.EntryIDs, GlogIndexMaxEntries)
	if !ok {
		AckReason("VALIDATION_FAILED", "entry_ids", false, nil)
		return
	}
	call, ok := parseGlogOwnerCall(&GlogOwnerCall{Minute: req.Minute, Counter: req.Counter, Sig: req.Sig})
	if !ok {
		AckReason("VALIDATION_FAILED", "sig", false, nil)
		return
	}
	nowMs := NowMillis()
	if !glogClockHolds(call.minute, nowMs) {
		return
	}
	var pins []glogIndexPin
	if err := DBQueryBatchInto([]DBOp{Query(glogIndexPinSQL, req.IndexID)}, []interface{}{&pins}); err != nil {
		AckDBError(fn+": step:pin", err)
		return
	}
	if len(pins) == 0 {
		AckError(GroupIndexUnknown, "no entry was ever put to this index", false)
		return
	}
	if !glogVerify(pins[0].IndexSignPub, GlogIndexPruneMsg(indexID, ids, call.minute, call.counter), call.sig) {
		AckError(GlogBadSignature, "the index key did not sign this prune", false)
		return
	}
	mark, ok := glogMarkOrFail(fn)
	if !ok {
		return
	}
	nowMin := nowMs / 60000
	sigHash := glogSigHash(call.sig)
	res, err := DBTransaction([]DBOp{
		Exec(glogReplayTakePlainSQL, sigHash, nowMin, mark),
		Exec(glogIndexPruneSQL, req.IndexID, glogJSONList(req.EntryIDs), sigHash, mark),
		Exec(glogReplayPruneSQL, nowMin-GlogReplayKeepMin, glogReplayPruneBatch),
	})
	if err != nil {
		AckDBError(fn+": step:commit", err)
		return
	}
	if res.At(0).RowsAffected != 1 {
		AckError(GlogReplay, "this signed prune was already taken", true)
		return
	}
	deleted := res.At(1).RowsAffected
	var count []struct {
		N int64 `json:"n"`
	}
	if err := DBQueryBatchInto([]DBOp{Query(glogIndexCountAll, req.IndexID)}, []interface{}{&count}); err != nil {
		AckDBError(fn+": step:count", err)
		return
	}
	if len(count) != 1 {
		// After the commit: the prune may have landed, so not GLOG_INTERNAL
		// (which says nothing did). A retry signs a new counter and deletes
		// whatever is still there.
		LogError(fn + ": step:count malformed")
		AckError("STORAGE_ERROR", "the index's count could not be read", true)
		return
	}
	AckOk(map[string]interface{}{"deleted": deleted, "count": count[0].N})
}
