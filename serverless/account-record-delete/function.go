// account-record-delete — handler for the `account-record.delete` op
// (oramahost/accountrecords.go).
//
// A device removes one of its account's sealed records at the version it
// expects: the primary's cleanup of a tombstone older than 30 days, and the
// old epoch's ids after a re-key. Compare-and-set like a put: a row at another
// version is RECORD_VERSION_CONFLICT with the current row in `details`; a row
// that is gone already is done, `{ deleted: false }` — the outcome the device
// asked for, said apart from the delete that made it (`{ deleted: true }`).
//
// An accepted delete appends `record.changed { record_id, version, deleted:
// true }` to the account's records topic in its own commit, and wakes it.
//
// A client write: its request key is the record, the version AND
// `record_digest` (the put's rule) — the hex sha256 the device
// computes of the tombstone it deletes, as it holds it opened (the server
// never sees the plaintext and does not check it: the version is the guard).
// A record deleted, created again and deleted again at the same version is
// another tombstone, so another request: a key of the record and the version
// alone answered the second delete "done" from the first's record and left the
// row standing. The same delete sent again carries the same digest and is
// answered as it was.
// RATE_LIMITED `record_put_budget`, the puts' budget.
package main

import (
	"strconv"

	oh "anchat/serverless/oramahost"
)

type request struct {
	RecordID        string `json:"record_id"`
	ExpectedVersion *int64 `json:"expected_version"`
	RecordDigest    string `json:"record_digest"`
}

const (
	// guardSQL: the row stands at the expected version. Args: the account, the
	// record, the version.
	guardSQL = `EXISTS (SELECT 1 FROM account_records WHERE user_id = ? AND record_id = ? AND version = ?)`
	// refusalSQL: gone already is done; another version a conflict. Args: the
	// account and the record, then RecordConflictArgs.
	refusalSQL = `CASE WHEN NOT EXISTS (SELECT 1 FROM account_records WHERE user_id = ? AND record_id = ?)
	    THEN json_object('result', json_object('deleted', json('false')))
	    ELSE ` + oh.RecordConflictSQL + ` END`
	deleteSQL = `DELETE FROM account_records WHERE user_id = ? AND record_id = ? AND version = ? AND `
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
	if req.ExpectedVersion == nil || *req.ExpectedVersion < 1 {
		oh.AckReason("VALIDATION_FAILED", "expected_version", false, nil)
		return
	}
	if !oh.IsHex64(req.RecordDigest) {
		oh.AckReason("VALIDATION_FAILED", "record_digest", false, nil)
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
	w, done := oh.BeginWrite("account-record.delete", caller,
		oh.RequestKey(req.RecordID, strconv.FormatInt(expected, 10), req.RecordDigest), req)
	if done {
		return
	}
	if !oh.AckRecordPutBudgetSpent(caller) {
		return
	}
	home := oh.AccountRecordsTopic(caller)
	applied := w.Applied()
	w.Commit(oh.Write{
		Home:  home,
		Guard: oh.Cond{SQL: guardSQL, Args: []interface{}{caller, req.RecordID, expected}},
		Change: []oh.DBOp{oh.Exec(deleteSQL+applied.SQL,
			append([]interface{}{caller, req.RecordID, expected}, applied.Args...)...)},
		Event: w.Event(home, oh.AccountRecordChanged,
			map[string]interface{}{"record_id": req.RecordID, "version": expected, "deleted": true},
			map[string]string{"record_id": req.RecordID}, 0),
	}, oh.Done(map[string]interface{}{"deleted": true}),
		oh.RefusedFrom(refusalSQL, append([]interface{}{caller, req.RecordID}, oh.RecordConflictArgs(caller, req.RecordID)...)...))
}
