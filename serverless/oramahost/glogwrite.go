package oramahost

import (
	"encoding/json"
)

// group-log-slot-put and group-log-box-put.
//
// Both are signed by a write token of the CURRENT set and paid with write
// tokens (one per started 16 KiB stored). The same order as an append: shape
// and size free, the receipt key, the tokens (free on a refusal), then the log
// as it stands — a refusal there spends one token.

type GlogSlotPutRequest struct {
	LogID            string            `json:"log_id"`
	SetGen           *int64            `json:"set_gen"`
	ExpectedPutCount *int64            `json:"expected_put_count"`
	Blob             string            `json:"blob"`
	TokenPub         string            `json:"token_pub"`
	SigToken         string            `json:"sig_token"`
	WriteTokens      []json.RawMessage `json:"write_tokens"`
}

// glogSlotState is what a slot put is judged on.
type glogSlotState struct {
	Log        *glogLogRow
	Slot       *glogSlotRow
	TokenInSet bool
	Spent      map[string]bool
}

// judgeGlogSlotPut is the judgement of a slot put (pure). blobHash is hex.
func judgeGlogSlotPut(logID []byte, setGen, expected int64, blob []byte, blobHash string, tokenPub, sig []byte,
	st glogSlotState, hashes []string) glogVerdict {
	refuse := func(code, msg string, details map[string]interface{}) glogVerdict {
		return glogVerdict{code: code, message: msg, details: details, chargeOne: true}
	}
	if st.Log == nil {
		return refuse(GlogUnknown, "no such log", nil)
	}
	if st.Log.State != "live" {
		return refuse(GlogGone, "the log has ended", map[string]interface{}{"state": st.Log.State})
	}
	if st.Slot != nil && st.Slot.PutCount == expected+1 && st.Slot.BlobHash == blobHash && st.Slot.SetGen == setGen {
		return glogVerdict{dedupe: &glogEntryAt{Rev: st.Slot.PutCount, EntryHash: blobHash, Receipt: st.Slot.Receipt}}
	}
	if !VerifyEd25519Strict(sig, GlogSlotMsg(logID, setGen, expected, blob), tokenPub) {
		return refuse(GlogBadSignature, "the token did not sign this slot", nil)
	}
	// The generation before the membership: a put for a set that has moved is
	// GLOG_STALE (read the log, its token is of the old set), apart from a
	// token the CURRENT generation does not hold (GLOG_NOT_IN_SET).
	if setGen != st.Log.SetGen {
		return refuse(GlogStale, "the set moved", map[string]interface{}{"tail_rev": st.Log.TailRev, "tail_hash": st.Log.TailHash})
	}
	if !st.TokenInSet {
		return refuse(GlogNotInSet, "the token is not in the current set", nil)
	}
	held := int64(0)
	if st.Slot != nil {
		held = st.Slot.PutCount
	}
	if held != expected {
		return refuse(GlogSlotStale, "the slot moved", map[string]interface{}{"put_count": held})
	}
	for _, h := range hashes {
		if st.Spent[h] {
			return refuse(GlogBudget, "a token is spent", map[string]interface{}{"reason": GlogBudgetTokens})
		}
	}
	return glogVerdict{spend: hashes}
}

// GlogSlotPut is group-log-slot-put's main: the caller's slot of the current
// generation, CAS on put_count, answered with a slot receipt. A byte-identical
// retry after the put landed answers the same receipt.
func GlogSlotPut(p GlogPrimitives, req GlogSlotPutRequest) {
	const fn = "group-log-slot-put"
	logID, ok := GlogHex32(req.LogID)
	if !ok {
		AckReason("VALIDATION_FAILED", "log_id", false, nil)
		return
	}
	if req.SetGen == nil || *req.SetGen < 0 {
		AckReason("VALIDATION_FAILED", "set_gen", false, nil)
		return
	}
	if req.ExpectedPutCount == nil || *req.ExpectedPutCount < 0 {
		AckReason("VALIDATION_FAILED", "expected_put_count", false, nil)
		return
	}
	blob, ok := glogB64(req.Blob, GlogSlotBytes)
	if !ok {
		AckReason("VALIDATION_FAILED", "blob", false, nil)
		return
	}
	if len(blob) != GlogSlotBytes {
		AckErrorWithDetails(GlogTooLarge, "a slot is one class", false, map[string]interface{}{"class": GlogSlotBytes})
		return
	}
	tokenPub, ok := GlogHex32(req.TokenPub)
	if !ok {
		AckReason("VALIDATION_FAILED", "token_pub", false, nil)
		return
	}
	sig, ok := glogSig(req.SigToken)
	if !ok {
		AckReason("VALIDATION_FAILED", "sig_token", false, nil)
		return
	}
	if len(req.WriteTokens) != GlogWriteTokensFor(len(blob)) {
		AckReason("VALIDATION_FAILED", glogReasonWriteTokens, false, nil)
		return
	}
	receiptSeed, ok := glogReceiptSeed()
	if !ok {
		return
	}
	nowMs := NowMillis()
	day := GlogDayOf(nowMs)
	hashes, ok := glogRedeem(p, fn, GlogLabelWrite, req.WriteTokens, nowMs)
	if !ok {
		return
	}
	setGen, expected := *req.SetGen, *req.ExpectedPutCount
	blobHash := glogHex(glogH(blob))
	for attempt := 0; attempt < 2; attempt++ {
		st, err := readGlogSlotState(req.LogID, req.TokenPub, hashes)
		if err != nil {
			AckDBError(fn+": step:read", err)
			return
		}
		v := judgeGlogSlotPut(logID, setGen, expected, blob, blobHash, tokenPub, sig, st, hashes)
		if v.dedupe != nil {
			AckOk(map[string]interface{}{"token_pub": req.TokenPub, "set_gen": setGen, "put_count": v.dedupe.Rev,
				"blob_hash": blobHash, "receipt": v.dedupe.Receipt, "tokens_spent": 0, "duplicate": true})
			return
		}
		if v.refused() {
			glogRefuse(fn, v, req.LogID, hashes, day)
			return
		}
		mark, ok := glogMarkOrFail(fn)
		if !ok {
			return
		}
		putCount := expected + 1
		receipt := glogB64Enc(glogSign(receiptSeed, GlogSlotReceiptMsg(logID, tokenPub, setGen, putCount, glogH(blob))))
		spendList := glogJSONList(v.spend)
		res, err := DBTransaction([]DBOp{
			Exec(glogSlotHeadSQL, mark, day, req.LogID, setGen, req.LogID, req.TokenPub, req.LogID, req.TokenPub, expected, spendList),
			Exec(glogSlotPutSQL, req.LogID, req.TokenPub, setGen, req.Blob, putCount, blobHash, receipt, day, req.LogID, mark),
			Exec(glogSpendSQL, day, spendList, req.LogID, mark),
		})
		if err != nil {
			AckDBError(fn+": step:commit", err)
			return
		}
		if res.At(0).RowsAffected == 1 {
			AckOk(map[string]interface{}{"token_pub": req.TokenPub, "set_gen": setGen, "put_count": putCount,
				"blob_hash": blobHash, "receipt": receipt, "tokens_spent": len(v.spend), "duplicate": false})
			return
		}
	}
	glogAckRaced(fn, "slot put")
}

func readGlogSlotState(logID, tokenPub string, hashes []string) (glogSlotState, error) {
	var logs []glogLogRow
	var slots []glogSlotRow
	var tokens []struct {
		TokenPub string `json:"token_pub"`
	}
	var spent []struct {
		TokenHash string `json:"token_hash"`
	}
	err := DBQueryBatchInto([]DBOp{
		Query(glogLogSQL, logID),
		Query(glogSlotSQL, logID, tokenPub),
		Query(glogTokenInSetSQL, logID, tokenPub),
		Query(glogSpentAnySQL, glogJSONList(hashes)),
	}, []interface{}{&logs, &slots, &tokens, &spent})
	if err != nil {
		return glogSlotState{}, err
	}
	st := glogSlotState{TokenInSet: len(tokens) > 0, Spent: map[string]bool{}}
	if len(logs) > 0 {
		st.Log = &logs[0]
	}
	if len(slots) > 0 {
		st.Slot = &slots[0]
	}
	for _, s := range spent {
		st.Spent[s.TokenHash] = true
	}
	return st, nil
}

// --- group-log-box-put -------------------------------------------------------------

type GlogBoxPutRequest struct {
	LogID       string            `json:"log_id"`
	SetGen      *int64            `json:"set_gen"`
	Blob        string            `json:"blob"`
	TokenPub    string            `json:"token_pub"`
	SigToken    string            `json:"sig_token"`
	WriteTokens []json.RawMessage `json:"write_tokens"`
}

// glogBoxState is what a box put is judged on.
type glogBoxState struct {
	Log        *glogLogRow
	TokenInSet bool
	HeldGen    *int64 // the box's generation, when it stands
	GenCount   int64
	Spent      map[string]bool
}

// judgeGlogBoxPut is the judgement of a box put (pure).
func judgeGlogBoxPut(logID []byte, setGen int64, blob, tokenPub, sig []byte, st glogBoxState, hashes []string) glogVerdict {
	refuse := func(code, msg string, details map[string]interface{}) glogVerdict {
		return glogVerdict{code: code, message: msg, details: details, chargeOne: true}
	}
	if st.Log == nil {
		return refuse(GlogUnknown, "no such log", nil)
	}
	if st.Log.State != "live" {
		return refuse(GlogGone, "the log has ended", map[string]interface{}{"state": st.Log.State})
	}
	if st.HeldGen != nil && *st.HeldGen == setGen && setGen == st.Log.SetGen {
		return glogVerdict{dedupe: &glogEntryAt{}}
	}
	if !VerifyEd25519Strict(sig, GlogBoxPutMsg(logID, setGen, blob), tokenPub) {
		return refuse(GlogBadSignature, "the token did not sign this box", nil)
	}
	// The generation before the membership: a put for a set that has moved is
	// GLOG_STALE (read the log, its token is of the old set), apart from a
	// token the CURRENT generation does not hold (GLOG_NOT_IN_SET).
	if setGen != st.Log.SetGen {
		return refuse(GlogStale, "the set moved", map[string]interface{}{"tail_rev": st.Log.TailRev, "tail_hash": st.Log.TailHash})
	}
	if !st.TokenInSet {
		return refuse(GlogNotInSet, "the token is not in the current set", nil)
	}
	if st.GenCount+1 > GlogBoxesPerGen {
		return refuse(GlogBudget, "the generation holds its most boxes", map[string]interface{}{"reason": GlogBudgetBoxes})
	}
	for _, h := range hashes {
		if st.Spent[h] {
			return refuse(GlogBudget, "a token is spent", map[string]interface{}{"reason": GlogBudgetTokens})
		}
	}
	return glogVerdict{spend: hashes}
}

// GlogBoxPut is group-log-box-put's main: one box of the current generation,
// unlabelled, kept under box_id = SHA-256(blob) (glogWire.ts boxIdOf), signed
// by a token of the set over boxPutMessage.
func GlogBoxPut(p GlogPrimitives, req GlogBoxPutRequest) {
	const fn = "group-log-box-put"
	logID, ok := GlogHex32(req.LogID)
	if !ok {
		AckReason("VALIDATION_FAILED", "log_id", false, nil)
		return
	}
	if req.SetGen == nil || *req.SetGen < 0 {
		AckReason("VALIDATION_FAILED", "set_gen", false, nil)
		return
	}
	blob, ok := glogB64(req.Blob, GlogBoxMaxBytes)
	if !ok {
		if _, any := glogB64(req.Blob, GlogClass2M); any {
			AckErrorWithDetails(GlogTooLarge, "a box is at most its bound", false, map[string]interface{}{"class": GlogBoxMaxBytes})
			return
		}
		AckReason("VALIDATION_FAILED", "blob", false, nil)
		return
	}
	tokenPub, ok := GlogHex32(req.TokenPub)
	if !ok {
		AckReason("VALIDATION_FAILED", "token_pub", false, nil)
		return
	}
	sig, ok := glogSig(req.SigToken)
	if !ok {
		AckReason("VALIDATION_FAILED", "sig_token", false, nil)
		return
	}
	if len(req.WriteTokens) != GlogWriteTokensFor(len(blob)) {
		AckReason("VALIDATION_FAILED", glogReasonWriteTokens, false, nil)
		return
	}
	nowMs := NowMillis()
	day := GlogDayOf(nowMs)
	hashes, ok := glogRedeem(p, fn, GlogLabelWrite, req.WriteTokens, nowMs)
	if !ok {
		return
	}
	setGen := *req.SetGen
	boxID := glogHex(GlogBoxID(blob))
	for attempt := 0; attempt < 2; attempt++ {
		st, err := readGlogBoxState(req.LogID, req.TokenPub, setGen, boxID, hashes)
		if err != nil {
			AckDBError(fn+": step:read", err)
			return
		}
		v := judgeGlogBoxPut(logID, setGen, blob, tokenPub, sig, st, hashes)
		if v.dedupe != nil {
			AckOk(map[string]interface{}{"box_id": boxID, "set_gen": setGen, "tokens_spent": 0, "duplicate": true})
			return
		}
		if v.refused() {
			glogRefuse(fn, v, req.LogID, hashes, day)
			return
		}
		mark, ok := glogMarkOrFail(fn)
		if !ok {
			return
		}
		spendList := glogJSONList(v.spend)
		res, err := DBTransaction([]DBOp{
			Exec(glogBoxHeadSQL, mark, day, req.LogID, setGen, req.LogID, req.TokenPub, spendList,
				req.LogID, setGen, 1, GlogBoxesPerGen),
			Exec(glogBoxPutSQL, req.LogID, setGen, boxID, req.Blob, len(blob), day, req.LogID, mark),
			Exec(glogSpendSQL, day, spendList, req.LogID, mark),
		})
		if err != nil {
			AckDBError(fn+": step:commit", err)
			return
		}
		if res.At(0).RowsAffected == 1 {
			AckOk(map[string]interface{}{"box_id": boxID, "set_gen": setGen, "tokens_spent": len(v.spend), "duplicate": false})
			return
		}
	}
	glogAckRaced(fn, "box put")
}

func readGlogBoxState(logID, tokenPub string, setGen int64, boxID string, hashes []string) (glogBoxState, error) {
	var logs []glogLogRow
	var tokens []struct {
		TokenPub string `json:"token_pub"`
	}
	var held []struct {
		SetGen int64 `json:"set_gen"`
	}
	var count []struct {
		N int64 `json:"n"`
	}
	var spent []struct {
		TokenHash string `json:"token_hash"`
	}
	err := DBQueryBatchInto([]DBOp{
		Query(glogLogSQL, logID),
		Query(glogTokenInSetSQL, logID, tokenPub),
		Query(glogBoxHeldSQL, logID, boxID),
		Query(glogBoxesCountSQL, logID, setGen),
		Query(glogSpentAnySQL, glogJSONList(hashes)),
	}, []interface{}{&logs, &tokens, &held, &count, &spent})
	if err != nil {
		return glogBoxState{}, err
	}
	st := glogBoxState{TokenInSet: len(tokens) > 0, Spent: map[string]bool{}}
	if len(logs) > 0 {
		st.Log = &logs[0]
	}
	if len(held) > 0 {
		g := held[0].SetGen
		st.HeldGen = &g
	}
	if len(count) > 0 {
		st.GenCount = count[0].N
	}
	for _, s := range spent {
		st.Spent[s.TokenHash] = true
	}
	return st, nil
}
