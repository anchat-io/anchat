package oramahost

import (
	"encoding/json"
)

// group-log-read, group-log-slot-index, group-log-slot-get, group-log-box-index
// and group-log-box-get.
//
// A read asks by log id, paid with ONE read token per call (spent before the
// read, so a refusal after the token check has spent it), or made with the
// owner key (group-log-read, -slot-index and -slot-get only). It reads
// with consistency "none", as sync.deltas reads: the gateway routes a
// stale follower's read to the leader.

// glogReadCredential takes a read call's credential: its read token (spent,
// with the log's last-seen day moved, in one commit) or its owner-key call.
// It answers GLOG_UNKNOWN, and GLOG_GONE with the log's final entry, for the
// log it then reads. ok=false: it has answered.
func glogReadCredential(p GlogPrimitives, fn, function, logID string, requestHash []byte, readToken json.RawMessage,
	oc *GlogOwnerCall) (*glogLogRow, bool) {
	if (len(readToken) > 0) == (oc != nil) {
		AckReason("VALIDATION_FAILED", glogReasonCredential, false, nil)
		return nil, false
	}
	nowMs := NowMillis()
	day := GlogDayOf(nowMs)
	if oc != nil {
		if function == "" {
			AckReason("VALIDATION_FAILED", glogReasonOwnerCall, false, nil)
			return nil, false
		}
		call, ok := parseGlogOwnerCall(oc)
		if !ok {
			AckReason("VALIDATION_FAILED", glogReasonOwnerCall, false, nil)
			return nil, false
		}
		if !glogClockHolds(call.minute, nowMs) {
			return nil, false
		}
		log, ok := glogReadLog(fn, logID, "")
		if !ok || !glogLogStands(fn, logID, log) {
			return nil, false
		}
		if !glogTakeOwnerCall(fn, function, logID, log, requestHash, call, nowMs) {
			return nil, false
		}
		return log, true
	}
	hashes, ok := glogRedeem(p, fn, GlogLabelRead, []json.RawMessage{readToken}, nowMs)
	if !ok {
		return nil, false
	}
	res, err := DBTransaction([]DBOp{
		Exec(glogSpendReadSQL, hashes[0], day),
		Exec(glogLastSeenSQL, day, logID, day),
	})
	if err != nil {
		AckDBError(fn+": step:spend", err)
		return nil, false
	}
	if res.At(0).RowsAffected != 1 {
		glogAckBudget(GlogBudgetTokens)
		return nil, false
	}
	log, ok := glogReadLog(fn, logID, "none")
	if !ok || !glogLogStands(fn, logID, log) {
		return nil, false
	}
	return log, true
}

// glogReadLog reads a log's row (nil: none). ok=false: it has answered.
func glogReadLog(fn, logID, consistency string) (*glogLogRow, bool) {
	var logs []glogLogRow
	if err := DBQueryBatchIntoConsistency([]DBOp{Query(glogLogSQL, logID)}, []interface{}{&logs}, consistency); err != nil {
		AckDBError(fn+": step:read_log", err)
		return nil, false
	}
	if len(logs) == 0 {
		return nil, true
	}
	return &logs[0], true
}

// glogMarkRow is a row of glogChangeMarkSQL.
type glogMarkRow struct {
	CommitMark string `json:"commit_mark"`
}

// glogChangeMarkOf is what group-log-read, -slot-index and -box-index answer as
// `change_mark`: a digest of the log row's commit mark, which every commit on
// the log (an append, the create, a slot put, a box put) sets anew and nothing
// else touches. It moves exactly when one of the things these three answers
// show moves; it names no writer, and the raw mark (the guard of the commit's
// own statements) is never served. Its statement is the first of the batch
// that reads the rows answered with: each call is routed on its own, so a mark
// read in another call could come from another node. Read before the rows, a
// write landing meanwhile can only leave the mark older than the rows: the
// reader looks once more than needed, never less. A row with no mark answers
// none (ok=false).
func glogChangeMarkOf(logID []byte, rows []glogMarkRow) (string, bool) {
	if len(rows) != 1 || rows[0].CommitMark == "" {
		return "", false
	}
	return glogHex(glogH(glogCat([]byte(GlogChangeMarkLabel), logID, []byte(rows[0].CommitMark)))), true
}

// glogLogStands answers GLOG_UNKNOWN, or GLOG_GONE {state, final, owner_chain}
// for a log that ended: every read of a gone log carries its final entry (a
// delete's, or a move's, whose sealed half names the new log), so a member
// learns how the log ended from whichever read it made, with the token that
// read spent. The final entry and the owner-key chain are kept with the row for
// the log's life (glogFinalEntriesSQL): `owner_chain` is the kept clears of
// the owner-change entries after genesis and below the final, in rev order, so
// a member whose tail is before a transfer walks from the owner key it holds to
// the one that signed the final. A gone log without its
// final is GLOG_INTERNAL {final_missing}, never a GLOG_GONE that lacks it; a
// chain past GlogOwnerChainMax is GLOG_INTERNAL {owner_chain_too_long}, never a
// chain cut short. true: the log is live.
func glogLogStands(fn, logID string, log *glogLogRow) bool {
	if log == nil {
		AckError(GlogUnknown, "no such log", false)
		return false
	}
	if log.State == "live" {
		return true
	}
	var final, chain []glogEntryRow
	if err := DBQueryBatchIntoConsistency([]DBOp{
		Query(glogFinalEntrySQL, logID),
		Query(glogOwnerChainSQL, logID, logID, GlogOwnerChainMax+1),
	}, []interface{}{&final, &chain}, "none"); err != nil {
		AckDBError(fn+": step:final_entry", err)
		return false
	}
	if len(final) == 0 {
		LogError(fn + ": step:final_entry missing")
		glogAckInternal(GlogInternalFinalMissing, "the log ended and its final entry could not be read", true)
		return false
	}
	if len(chain) > GlogOwnerChainMax {
		LogError(fn + ": step:owner_chain too long")
		glogAckInternal(GlogInternalOwnerChain, "the log ended with more owner changes than a gone answer carries", false)
		return false
	}
	ownerChain := make([]map[string]interface{}, len(chain))
	for i, r := range chain {
		ownerChain[i] = r.keptAnswer()
	}
	AckErrorWithDetails(GlogGone, "the log has ended", false,
		map[string]interface{}{"state": log.State, "final": final[0].answer(), "owner_chain": ownerChain})
	return false
}

// --- group-log-read ------------------------------------------------------------

type GlogReadRequest struct {
	LogID       string          `json:"log_id"`
	SinceRev    *int64          `json:"since_rev"`
	WantKept    bool            `json:"want_kept"`
	KeptFromRev int64           `json:"kept_from_rev"`
	ReadToken   json.RawMessage `json:"read_token"`
	OwnerCall   *GlogOwnerCall  `json:"owner_call"`
}

// GlogRead is group-log-read's main: genesis (entry 0 as a kept clear), then
// the entries from since_rev (at or above oldest_rev) in a page of up to 512
// KiB that always carries at least one whole entry; on request (want_kept), the
// kept clears from kept_from_rev — genesis, every root entry and every admin-
// or owner-key entry, the clear half with the hashes of its other halves
// (the client's GlogKeptClear) — in pages: kept_more says exactly whether
// more stand after the page; ask again from kept_next. A log that ended answers GLOG_GONE with its final
// entry and its owner-key chain (glogLogStands).
func GlogRead(p GlogPrimitives, req GlogReadRequest) {
	const fn = "group-log-read"
	logID, ok := GlogHex32(req.LogID)
	if !ok {
		AckReason("VALIDATION_FAILED", "log_id", false, nil)
		return
	}
	if req.SinceRev == nil || *req.SinceRev < 0 || req.KeptFromRev < 0 {
		AckReason("VALIDATION_FAILED", "since_rev", false, nil)
		return
	}
	sinceRev := *req.SinceRev
	requestHash := glogH(GlogReadReq(logID, sinceRev, req.WantKept, req.KeptFromRev))
	log, ok := glogReadCredential(p, fn, GlogFnRead, req.LogID, requestHash, req.ReadToken, req.OwnerCall)
	if !ok {
		return
	}
	from := sinceRev
	if from < log.OldestRev {
		from = log.OldestRev
	}
	var marks []glogMarkRow
	var genesis, page, kept []glogEntryRow
	// MUTATION: the mark read after the rows — a write landing between them leaves a mark
	// newer than the rows answered, and the reader skips what it never saw.
	ops := []DBOp{
		Query(glogChangeMarkSQL, req.LogID),
		Query(glogGenesisRowSQL, req.LogID),
		Query(glogPageSQL, req.LogID, from, req.LogID, GlogPageBytes, GlogPageMaxEntries),
	}
	dests := []interface{}{&marks, &genesis, &page}
	if req.WantKept {
		ops = append(ops, Query(glogKeptPageSQL, req.LogID, req.KeptFromRev, req.LogID, GlogPageBytes, GlogPageMaxEntries))
		dests = append(dests, &kept)
	}
	if err := DBQueryBatchIntoConsistency(ops, dests, "none"); err != nil {
		AckDBError(fn+": step:page", err)
		return
	}
	if len(genesis) != 1 {
		// Entry 0 is kept for the log's life (a root entry): a live log without
		// it is the log's defect, not a request lost on the way.
		LogError(fn + ": step:genesis missing")
		glogAckInternal(GlogInternalGenesis, "the log's genesis could not be read", true)
		return
	}
	entries := make([]map[string]interface{}, len(page))
	last := from - 1
	for i, r := range page {
		entries[i] = r.answer()
		last = r.Rev
	}
	out := map[string]interface{}{
		"state": log.State, "genesis": genesis[0].keptAnswer(), "tail_rev": log.TailRev, "tail_hash": log.TailHash,
		"oldest_rev": log.OldestRev, "set_gen": log.SetGen, "entries": entries, "more": last < log.TailRev,
	}
	if mark, ok := glogChangeMarkOf(logID, marks); ok {
		out["change_mark"] = mark
	}
	if req.WantKept {
		keptOut := make([]map[string]interface{}, len(kept))
		keptLast := req.KeptFromRev - 1
		for i, r := range kept {
			keptOut[i] = r.keptAnswer()
			keptLast = r.Rev
		}
		more := false
		if len(kept) > 0 {
			var rest []struct {
				More int64 `json:"more"`
			}
			if err := DBQueryBatchIntoConsistency([]DBOp{Query(glogKeptMoreSQL, req.LogID, keptLast)}, []interface{}{&rest}, "none"); err != nil {
				AckDBError(fn+": step:kept_more", err)
				return
			}
			more = len(rest) == 1 && rest[0].More == 1
		}
		out["kept"] = keptOut
		out["kept_next"] = keptLast + 1
		out["kept_more"] = more
	}
	AckOk(out)
}

// --- group-log-slot-index --------------------------------------------------------

type GlogSlotIndexRequest struct {
	LogID     string          `json:"log_id"`
	ReadToken json.RawMessage `json:"read_token"`
	OwnerCall *GlogOwnerCall  `json:"owner_call"`
}

type glogSlotIndexRow struct {
	TokenPub string `json:"token_pub"`
	SetGen   int64  `json:"set_gen"`
	PutCount int64  `json:"put_count"`
	BlobHash string `json:"blob_hash"`
	Receipt  string `json:"receipt"`
}

// GlogSlotIndex is group-log-slot-index's main: (token_pub, set_gen, put_count,
// blob_hash, slot receipt) of both generations.
func GlogSlotIndex(p GlogPrimitives, req GlogSlotIndexRequest) {
	const fn = "group-log-slot-index"
	logID, ok := GlogHex32(req.LogID)
	if !ok {
		AckReason("VALIDATION_FAILED", "log_id", false, nil)
		return
	}
	log, ok := glogReadCredential(p, fn, GlogFnSlotIndex, req.LogID, glogH(GlogSlotIndexReq(logID)), req.ReadToken, req.OwnerCall)
	if !ok {
		return
	}
	var marks []glogMarkRow
	var cur, prev []glogSlotIndexRow
	if err := DBQueryBatchIntoConsistency([]DBOp{
		Query(glogChangeMarkSQL, req.LogID),
		Query(glogSlotIndexSQL, req.LogID),
		Query(glogSlotPrevIndexSQL, req.LogID),
	}, []interface{}{&marks, &cur, &prev}, "none"); err != nil {
		AckDBError(fn+": step:index", err)
		return
	}
	// Both generations in one list, each row naming its own (the client's
	// GlogSlotIndexAnswer).
	slots := append(append([]glogSlotIndexRow{}, cur...), prev...)
	out := map[string]interface{}{"set_gen": log.SetGen, "slots": slots}
	if mark, ok := glogChangeMarkOf(logID, marks); ok {
		out["change_mark"] = mark
	}
	AckOk(out)
}

// --- group-log-slot-get ----------------------------------------------------------

type GlogSlotGetRequest struct {
	LogID      string          `json:"log_id"`
	BlobHashes []string        `json:"blob_hashes"`
	ReadToken  json.RawMessage `json:"read_token"`
	OwnerCall  *GlogOwnerCall  `json:"owner_call"`
}

type glogSlotBlobRow struct {
	TokenPub string `json:"token_pub"`
	SetGen   int64  `json:"set_gen"`
	PutCount int64  `json:"put_count"`
	BlobHash string `json:"blob_hash"`
	Blob     string `json:"blob"`
}

// GlogSlotGet is group-log-slot-get's main: the slot blobs named by hash (up to
// 16), from either generation.
func GlogSlotGet(p GlogPrimitives, req GlogSlotGetRequest) {
	const fn = "group-log-slot-get"
	logID, ok := GlogHex32(req.LogID)
	if !ok {
		AckReason("VALIDATION_FAILED", "log_id", false, nil)
		return
	}
	hashes, ok := glogHexList(req.BlobHashes, GlogSlotGetMax)
	if !ok {
		AckReason("VALIDATION_FAILED", "blob_hashes", false, nil)
		return
	}
	if _, ok := glogReadCredential(p, fn, GlogFnSlotGet, req.LogID, glogH(GlogSlotGetReq(logID, hashes)), req.ReadToken, req.OwnerCall); !ok {
		return
	}
	var rows []glogSlotBlobRow
	list := glogJSONList(req.BlobHashes)
	if err := DBQueryBatchIntoConsistency([]DBOp{Query(glogSlotGetSQL, req.LogID, list, req.LogID, list)},
		[]interface{}{&rows}, "none"); err != nil {
		AckDBError(fn+": step:blobs", err)
		return
	}
	if rows == nil {
		rows = []glogSlotBlobRow{}
	}
	AckOk(map[string]interface{}{"blobs": rows})
}

// glogHexList decodes 1..max distinct 32-byte hex values.
func glogHexList(items []string, max int) ([][]byte, bool) {
	if len(items) < 1 || len(items) > max {
		return nil, false
	}
	seen := make(map[string]bool, len(items))
	out := make([][]byte, len(items))
	for i, s := range items {
		b, ok := GlogHex32(s)
		if !ok || seen[s] {
			return nil, false
		}
		seen[s] = true
		out[i] = b
	}
	return out, true
}

// --- group-log-box-index ---------------------------------------------------------

type GlogBoxIndexRequest struct {
	LogID      string          `json:"log_id"`
	AfterBoxID string          `json:"after_box_id"`
	ReadToken  json.RawMessage `json:"read_token"`
}

type glogBoxIndexRow struct {
	BoxID  string `json:"box_id"`
	SetGen int64  `json:"set_gen"`
	Bytes  int64  `json:"bytes"`
}

// GlogBoxIndex is group-log-box-index's main: a page of (box_id, set_gen,
// size) after an id, both generations.
func GlogBoxIndex(p GlogPrimitives, req GlogBoxIndexRequest) {
	const fn = "group-log-box-index"
	logID, ok := GlogHex32(req.LogID)
	if !ok {
		AckReason("VALIDATION_FAILED", "log_id", false, nil)
		return
	}
	if req.AfterBoxID != "" {
		if _, ok := GlogHex32(req.AfterBoxID); !ok {
			AckReason("VALIDATION_FAILED", "after_box_id", false, nil)
			return
		}
	}
	log, ok := glogReadCredential(p, fn, "", req.LogID, nil, req.ReadToken, nil)
	if !ok {
		return
	}
	var marks []glogMarkRow
	var rows []glogBoxIndexRow
	if err := DBQueryBatchIntoConsistency([]DBOp{
		Query(glogChangeMarkSQL, req.LogID),
		Query(glogBoxIndexSQL, req.LogID, req.AfterBoxID, GlogBoxIndexPage+1),
	}, []interface{}{&marks, &rows}, "none"); err != nil {
		AckDBError(fn+": step:index", err)
		return
	}
	more := len(rows) > GlogBoxIndexPage
	if more {
		rows = rows[:GlogBoxIndexPage]
	}
	if rows == nil {
		rows = []glogBoxIndexRow{}
	}
	out := map[string]interface{}{"set_gen": log.SetGen, "boxes": rows, "more": more}
	if mark, ok := glogChangeMarkOf(logID, marks); ok {
		out["change_mark"] = mark
	}
	AckOk(out)
}

// --- group-log-box-get -----------------------------------------------------------

type GlogBoxGetRequest struct {
	LogID     string          `json:"log_id"`
	BoxIDs    []string        `json:"box_ids"`
	ReadToken json.RawMessage `json:"read_token"`
}

type glogBoxRow struct {
	BoxID  string `json:"box_id"`
	SetGen int64  `json:"set_gen"`
	Blob   string `json:"blob"`
}

// GlogBoxGet is group-log-box-get's main: the boxes named (up to 64).
func GlogBoxGet(p GlogPrimitives, req GlogBoxGetRequest) {
	const fn = "group-log-box-get"
	if _, ok := GlogHex32(req.LogID); !ok {
		AckReason("VALIDATION_FAILED", "log_id", false, nil)
		return
	}
	if _, ok := glogHexList(req.BoxIDs, GlogBoxGetMax); !ok {
		AckReason("VALIDATION_FAILED", "box_ids", false, nil)
		return
	}
	if _, ok := glogReadCredential(p, fn, "", req.LogID, nil, req.ReadToken, nil); !ok {
		return
	}
	var rows []glogBoxRow
	if err := DBQueryBatchIntoConsistency([]DBOp{Query(glogBoxGetSQL, req.LogID, glogJSONList(req.BoxIDs))},
		[]interface{}{&rows}, "none"); err != nil {
		AckDBError(fn+": step:boxes", err)
		return
	}
	if rows == nil {
		rows = []glogBoxRow{}
	}
	AckOk(map[string]interface{}{"boxes": rows})
}
