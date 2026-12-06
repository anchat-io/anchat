// log-issue — handler for the `log.issue` op (POPRF).
//
// A private group's log functions (group-log-*) take no session: a write pays
// with WRITE tokens, a read with READ tokens. The device gets them here, BLIND:
// it sends blinded elements, the server evaluates them under the label's root
// (introvoprf.DeriveGlogRoot, from GLOG_OPRF_SEED) with the key day as the
// POPRF info, with one batched DLEQ proof, and the device unblinds and checks
// the proof against the tweaked key of the root it pins (glogKeys.json). The
// answer names the root by its key id. So the server learns that this device
// took a batch of this label for this day, and cannot tell which log call
// spends which token.
//
// Session-bound, a FINISHED account, and NOT open to a pending device: a
// stolen phone's pending session must not draw an account's budget.
//
// THE AMOUNTS ARE FIXED, so the count says nothing of activity: every device
// takes 512 write and 2,048 read tokens per key day (introvoprf
// GlogWriteTokensPerDay / GlogReadTokensPerDay), whether or not it uses them,
// counted per (account, device, key day, label) in group_log_issued, never the
// tokens. A request asks for exactly the next batch: a full batch of 64 while
// the day's amount allows, the rest of it last (GlogBatchExpected). Any other
// count is GLOG_COUNT_MISMATCH {expected}; nothing left is the same code with
// the reason `issued` and expected 0.
//
// THE KEY DAY is today's or tomorrow's UTC day (tomorrow's, so a device holds
// tokens at the day's turn; the redeeming functions take today's only).
// Anything else well formed is GLOG_KEY_DAY {current}, judged before anything
// is read, counted or evaluated; the device re-selects from `current` once.
//
// A CLIENT WRITE: the same request sent again — a
// lost answer — gets the answer it was first given, so a lost answer never
// loses a batch of the day's fixed amount. Its key is the label, the key day
// and the digest of the request (another batch is another request, with other
// elements); the commit holds the count it was judged on, so two batches sent
// at once cannot both be issued.
//
// LOGGING: steps only. Never a key day beside an account, an element or a key.
package main

import (
	"encoding/base64"
	"strconv"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	Label   string   `json:"label"`
	KeyDay  int64    `json:"key_day"`
	Blinded []string `json:"blinded"`
}

// The refusal of a batch whose size is not the next batch of the day's fixed
// amount, and its reasons.
const (
	countMismatch       = "GLOG_COUNT_MISMATCH"
	reasonCount         = "count"
	reasonIssued        = "issued"
	reasonConcurrently  = "issued_concurrently"
	internalIssuedCount = "issued_count"
	internalEvaluate    = "evaluate"
	internalDigest      = "digest"
)

// issueBatch is introvoprf's issuance step (the key day judged, the label's root
// derived, the batch evaluated under the day's info). A variable, so a test
// drives the function's rules without the curve; introvoprf's tests hold the
// curve to the vectors, and one test here runs the real one.
var issueBatch = introvoprf.IssueGlogBatch

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	label, ok := introvoprf.ParseGlogLabel(req.Label)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "label", false, nil)
		return
	}
	if len(req.Blinded) < 1 || len(req.Blinded) > introvoprf.GlogBatch {
		oh.AckReason("VALIDATION_FAILED", "blinded", false, nil)
		return
	}
	deviceID, ok := oh.RequireOwnActiveDevice(caller)
	if !ok {
		return
	}
	blinded := make([][]byte, len(req.Blinded))
	for i, b := range req.Blinded {
		raw, err := base64.StdEncoding.Strict().DecodeString(b)
		if err != nil || len(raw) != introvoprf.ElementBytes || base64.StdEncoding.EncodeToString(raw) != b {
			oh.AckReason("VALIDATION_FAILED", "blinded_element", false, nil)
			return
		}
		blinded[i] = raw
	}
	nowMs := oh.NowMillis()
	if err := introvoprf.JudgeGlogIssueDay(req.KeyDay, nowMs); err != nil {
		if kd, isKeyDay := err.(*introvoprf.GlogKeyDayError); isKeyDay {
			oh.AckErrorWithDetails(introvoprf.GlogRefusalKeyDay, "the key day is not the server's today or tomorrow", false,
				map[string]interface{}{"current": kd.Current})
			return
		}
		oh.AckReason("VALIDATION_FAILED", "key_day", false, nil)
		return
	}
	seed, ok := oh.GlogOprfSeed()
	if !ok {
		return
	}
	digest, err := oh.RequestDigest(req)
	if err != nil {
		oh.LogError("log-issue: step:digest")
		oh.GlogAckInternal(internalDigest, "the request could not be digested", false)
		return
	}
	w, done := oh.BeginWrite("log.issue", caller, oh.RequestKey(label.Name(), strconv.FormatInt(req.KeyDay, 10), digest), req)
	if done {
		return
	}
	var issued []struct {
		Tokens int `json:"tokens"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		oh.Query(introvoprf.GlogIssuedReadSQL, caller, deviceID, req.KeyDay, label.Name()),
	}, []interface{}{&issued}); err != nil {
		oh.AckDBError("log-issue: step:issued_read", err)
		return
	}
	if len(issued) != 1 {
		// A SUM always answers one row: anything else is a read that did not,
		// before anything was written.
		oh.LogError("log-issue: step:issued_read malformed")
		oh.GlogAckInternal(internalIssuedCount, "the day's count could not be read", true)
		return
	}
	already := issued[0].Tokens
	expected := introvoprf.GlogBatchExpected(label, already)
	if expected == 0 {
		oh.AckReason(countMismatch, reasonIssued, false, map[string]interface{}{"expected": 0})
		return
	}
	if len(blinded) != expected {
		oh.AckReason(countMismatch, reasonCount, false, map[string]interface{}{"expected": expected})
		return
	}
	evaluated, proof, keyID, err := issueBatch(seed, label, req.KeyDay, nowMs, blinded)
	if err == introvoprf.ErrInvalidElement {
		oh.AckReason("VALIDATION_FAILED", "blinded_element", false, nil)
		return
	}
	if err != nil {
		oh.LogError("log-issue: step:evaluate failed")
		oh.GlogAckInternal(internalEvaluate, "the batch could not be evaluated", false)
		return
	}
	out := make([]string, len(evaluated))
	for i, e := range evaluated {
		out[i] = base64.StdEncoding.EncodeToString(e)
	}
	applied := w.Applied()
	w.Commit(oh.Write{
		Guard: oh.Cond{SQL: introvoprf.GlogIssuedGuardSQL, Args: []interface{}{caller, deviceID, req.KeyDay, label.Name(), already}},
		Change: []oh.DBOp{
			oh.Exec(introvoprf.GlogIssuedAddHead+applied.SQL+introvoprf.GlogIssuedAddTail,
				append([]interface{}{caller, deviceID, req.KeyDay, label.Name(), len(blinded)}, applied.Args...)...),
		},
	}, oh.Done(map[string]interface{}{
		"key_day": req.KeyDay, "key_id": keyID, "evaluated": out, "proof": base64.StdEncoding.EncodeToString(proof),
	}), oh.Refused(countMismatch, reasonConcurrently))
}
