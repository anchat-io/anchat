// account-records-list — handler for the `account-records.list` op
// (oramahost/accountrecords.go).
//
// A device reads its account's sealed records whole: on its first start, and
// when its cursor on the records topic is below the topic's prune mark (the
// events it missed are gone, the rows are not). Keyset pages by record id:
// `{ after_record_id?, limit }` (1..AccountRecordsPageMax, 100) → `{ records: [{ record_id, version,
// blob }], more }`. Only the caller's own rows; nothing it could not open.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	AfterRecordID string `json:"after_record_id"`
	Limit         int    `json:"limit"`
}

// pageSQL: the caller's records after the keyset, one more than the page to
// say whether more follow. Args: the account, the keyset ("" first), the
// page size plus one.
const pageSQL = `SELECT record_id, version, blob FROM account_records
 WHERE user_id = ? AND record_id > ? ORDER BY record_id LIMIT ?`

type record struct {
	RecordID string `json:"record_id"`
	Version  int64  `json:"version"`
	Blob     string `json:"blob"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	if req.AfterRecordID != "" && !oh.IsHex32(req.AfterRecordID) {
		oh.AckReason("VALIDATION_FAILED", "after_record_id", false, nil)
		return
	}
	if req.Limit < 1 || req.Limit > oh.AccountRecordsPageMax {
		oh.AckReason("VALIDATION_FAILED", "limit", false, map[string]interface{}{"max": oh.AccountRecordsPageMax})
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if _, ok := oh.RequireOwnActiveDevice(caller); !ok {
		return
	}
	var rows []record
	if err := oh.DBQueryV2(pageSQL, []interface{}{caller, req.AfterRecordID, req.Limit + 1}, &rows); err != nil {
		oh.AckDBError("account-records-list: step:page", err)
		return
	}
	more := len(rows) > req.Limit
	if more {
		rows = rows[:req.Limit]
	}
	if rows == nil {
		rows = []record{}
	}
	oh.AckOk(map[string]interface{}{"records": rows, "more": more})
}
