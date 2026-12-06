// account-record-put — handler for the `account-record.put` op
// (oramahost/accountrecords.go).
//
// A device writes one of its account's sealed records, compare-and-set on its
// version: `expected_version` 0 creates it (version 1), N replaces version N
// (N+1). Every accepted put appends `record.changed { record_id, version,
// blob }` to the account's records topic, in the put's own commit, and wakes
// it: the account's other devices follow that topic through `sync.deltas` and
// apply the change from the event (a blob over the event's bound is left out,
// and the device lists the record, oh.AccountRecordPutEvent).
//
// A client write: its request key is the record,
// the version it expects AND the digest of the sealed blob it carries, so the same put sent again is answered as the first was, and a
// DIFFERENT blob at the same version — another device's put, or this device's
// own record sealed afresh (the seal's nonce is random) after an answer it
// never heard — is another request: it reaches the version guard and is
// answered RECORD_VERSION_CONFLICT with the current row, which the device
// merges and puts again. A key of the record and the version alone met the
// first put's record and answered CONFLICT `request_key_reused`, final, and the
// device's value was then overwritten by the next fetch, unmerged.
//
// Each refusal by name:
//   - VALIDATION_FAILED `record_id` (not 32 lowercase hex), `expected_version`
//     (absent or negative), `blob_size` (over AccountRecordBlobMax, 32768 base64 characters), `blob`
//     (empty or not standard base64);
//   - RATE_LIMITED `record_put_budget` (600 an hour, 4000 a day);
//   - RECORD_LIMIT (a create past 20 000 rows);
//   - RECORD_VERSION_CONFLICT with the current row in `details` ({ version,
//     blob }; `{ version: 0 }` and no blob for a record the server does not
//     hold) — also a create that finds a row. The device opens it, merges by
//     the record's kind, and puts again with that version (at most 5 rounds).
//
// The server cannot read what it stores: the id is an HMAC, the blob sealed to
// the account's devices.
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"strconv"

	oh "anchat/serverless/oramahost"
)

type request struct {
	RecordID        string `json:"record_id"`
	ExpectedVersion *int64 `json:"expected_version"`
	Blob            string `json:"blob"`
}

const (
	// createGuardSQL: no row yet, and room for one more. Args: the account and
	// the record, the account, the limit.
	createGuardSQL = `NOT EXISTS (SELECT 1 FROM account_records WHERE user_id = ? AND record_id = ?)
	  AND (SELECT COUNT(*) FROM account_records WHERE user_id = ?) < ?`
	// replaceGuardSQL: the row stands at the expected version. Args: the
	// account, the record, the version.
	replaceGuardSQL = `EXISTS (SELECT 1 FROM account_records WHERE user_id = ? AND record_id = ? AND version = ?)`
	// limitRefusalSQL: a create refused for the account's row count rather
	// than a row it found. Args: the account and the record.
	limitRefusalSQL = `CASE WHEN NOT EXISTS (SELECT 1 FROM account_records WHERE user_id = ? AND record_id = ?)
	    THEN ` + `json_object('result', NULL, 'error', json_object('code', 'RECORD_LIMIT', 'message', 'record_limit',
	          'retryable', json('false'), 'details', json_object('reason', 'record_limit', 'max', ?)))` + `
	    ELSE ` + oh.RecordConflictSQL + ` END`
	insertSQL = `INSERT INTO account_records (user_id, record_id, version, blob, updated_min)
	 SELECT ?, ?, 1, ?, ? WHERE `
	replaceSQL = `UPDATE account_records SET version = version + 1, blob = ?, updated_min = ?
	 WHERE user_id = ? AND record_id = ? AND version = ? AND `
)

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if !oh.IsHex32(req.RecordID) {
		oh.AckReason("VALIDATION_FAILED", "record_id", false, nil)
		return
	}
	if req.ExpectedVersion == nil || *req.ExpectedVersion < 0 {
		oh.AckReason("VALIDATION_FAILED", "expected_version", false, nil)
		return
	}
	if len(req.Blob) > oh.AccountRecordBlobMax {
		oh.AckReason("VALIDATION_FAILED", "blob_size", false, map[string]interface{}{"max": oh.AccountRecordBlobMax})
		return
	}
	if !oh.ValidRecordBlob(req.Blob) {
		oh.AckReason("VALIDATION_FAILED", "blob", false, nil)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if _, ok := oh.RequireOwnActiveDevice(caller); !ok {
		return
	}
	expected := *req.ExpectedVersion
	w, done := oh.BeginWrite("account-record.put", caller,
		oh.RequestKey(req.RecordID, strconv.FormatInt(expected, 10), blobDigest(req.Blob)), req)
	if done {
		return
	}
	if !oh.AckRecordPutBudgetSpent(caller) {
		return
	}

	home := oh.AccountRecordsTopic(caller)
	nowMin := oh.NowMinute()
	applied := w.Applied()
	var guard oh.Cond
	var change oh.DBOp
	var refused oh.Answer
	if expected == 0 {
		guard = oh.Cond{SQL: createGuardSQL,
			Args: []interface{}{caller, req.RecordID, caller, oh.AccountRecordsPerAccount}}
		change = oh.Exec(insertSQL+applied.SQL,
			append([]interface{}{caller, req.RecordID, req.Blob, nowMin}, applied.Args...)...)
		refused = oh.RefusedFrom(limitRefusalSQL, append([]interface{}{caller, req.RecordID, oh.AccountRecordsPerAccount},
			oh.RecordConflictArgs(caller, req.RecordID)...)...)
	} else {
		guard = oh.Cond{SQL: replaceGuardSQL, Args: []interface{}{caller, req.RecordID, expected}}
		change = oh.Exec(replaceSQL+applied.SQL,
			append([]interface{}{req.Blob, nowMin, caller, req.RecordID, expected}, applied.Args...)...)
		refused = oh.RefusedFrom(oh.RecordConflictSQL, oh.RecordConflictArgs(caller, req.RecordID)...)
	}
	version := expected + 1
	w.Commit(oh.Write{
		Home:   home,
		Guard:  guard,
		Change: []oh.DBOp{change},
		Event: w.Event(home, oh.AccountRecordChanged, oh.AccountRecordPutEvent(req.RecordID, version, req.Blob),
			map[string]string{"record_id": req.RecordID}, 0),
	}, oh.Done(map[string]interface{}{"version": version}), refused)
}

// blobDigest is the hex sha256 of the sealed blob as the request carries it:
// the part of the request key that tells one put at a version from another.
func blobDigest(blob string) string {
	sum := sha256.Sum256([]byte(blob))
	return hex.EncodeToString(sum[:])
}
