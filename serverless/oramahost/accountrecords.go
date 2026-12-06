package oramahost

import "encoding/base64"

// THE ACCOUNT'S OWN STATE, SEALED TO ITS OWN DEVICES.
//
// Mutes, conversation pins, folders, backgrounds, person blocks, the doors an
// account handed and holds: state only the account reads,
// which used to be server rows that named the conversation or the person it
// was about. Each is now an `account_record`: an opaque id (an HMAC under a key
// only the account's devices hold), a version, a ciphertext. The server cannot
// read a record's kind, key or content; it keeps them, orders their writes by
// compare-and-set on the version, and tells the account's other devices that
// one changed (`record.changed { record_id, version }` on the account's own
// topic `user/<uid>/records`, which only the account may read).
//
// What it still learns, stated: that the account wrote some record at
// some minute, how many it has, and their sizes in Padmé classes.
//
// Three functions: account-record-put, account-records-list,
// account-record-delete. The figures are configuration, here and nowhere else.
const (
	// AccountRecordBlobMax: a record's blob, in standard base64 characters.
	// 32 KiB, not 16: a device's door pool holds a batch of
	// 32 contact doors (padded to 32, design S4) beside what is left of the last
	// one and its QR doors, about 25,000 characters sealed; one batch alone
	// sealed to 18,496 and was refused at 16 KiB.
	AccountRecordBlobMax = 32768
	// AccountRecordPutsPerHour / PerDay: what one account may write (a put or a
	// delete), counted whether or not the version matched.
	AccountRecordPutsPerHour = 600
	AccountRecordPutsPerDay  = 4000
	// AccountRecordsPerAccount: the rows one account may hold.
	AccountRecordsPerAccount = 20000
	// AccountRecordsPageMax: the rows one list page may return. 100, so a page
	// of the largest records stays at the 3.2 MB a page of 200 was at 16 KiB.
	AccountRecordsPageMax = 100
)

// AccountRecordChanged is the event a put or a delete appends to the account's
// records topic: `{ record_id, version }`, with the sealed `blob` of a put when
// it is at most AccountRecordEventBlobMax characters — so the account's other
// devices apply a change without a list round trip — and `deleted: true` for a
// delete. A put whose blob is larger names the record alone; the device lists
// it (`account-records.list`). Two facts: a blob absent from a put's event
// means "too large to carry", never "empty".
const AccountRecordChanged = "record.changed"

// AccountRecordEventBlobMax bounds the blob a records event carries, in base64
// characters: a sync page holds many events, and a contact record with its
// doors is the large kind. Configuration.
const AccountRecordEventBlobMax = 4096

// AccountRecordPutEvent is a put's event payload (AccountRecordChanged).
func AccountRecordPutEvent(recordID string, version int64, blob string) map[string]interface{} {
	data := map[string]interface{}{"record_id": recordID, "version": version}
	if len(blob) <= AccountRecordEventBlobMax {
		data["blob"] = blob
	}
	return data
}

// AccountRecordsTopic is the account's records topic.
func AccountRecordsTopic(userID string) string { return "user/" + userID + "/records" }

// ReasonRecordPutBudget — the reason of a RATE_LIMITED put or delete, with
// `retry_after` (seconds).
const ReasonRecordPutBudget = "record_put_budget"

// RecordPutBudgetKey is the account's record-write budget in user_lookups.
// Account ids are UUIDs, so no id spells the prefix.
func RecordPutBudgetKey(userID string) string { return "recput:" + userID }

// AckRecordPutBudgetSpent charges one record write to the account and reports
// true when it may go on; over budget it has answered RATE_LIMITED
// `record_put_budget` with `retry_after`, a host failure as one.
func AckRecordPutBudgetSpent(userID string) bool {
	retryAfter, allowed, err := spendUnits(RecordPutBudgetKey(userID), 1,
		AccountRecordPutsPerHour, AccountRecordPutsPerDay)
	return ackBudget("account-record: step:budget_failed", ReasonRecordPutBudget, retryAfter, allowed, err)
}

// ValidRecordBlob: non-empty standard base64 (strict, padded) of at most
// AccountRecordBlobMax characters. What it seals is the devices' to judge
// (`record-malformed`); the server holds the bytes it can check.
func ValidRecordBlob(blob string) bool {
	if blob == "" || len(blob) > AccountRecordBlobMax {
		return false
	}
	_, err := base64.StdEncoding.Strict().DecodeString(blob)
	return err == nil
}

// RecordConflictSQL is the refusal of a put or a delete whose expected version
// is not the row's (or a create that finds a row): RECORD_VERSION_CONFLICT
// with the current row in `details` ({ version, blob }), so the device merges
// by the record's kind and puts again with that version, without a read of
// its own. A record the server does not hold is `{ version: 0 }` with no blob
// (the device creates it, expected_version 0). Args: RecordConflictArgs.
const RecordConflictSQL = `json_object('result', NULL, 'error', json_object(
	   'code', 'RECORD_VERSION_CONFLICT', 'message', 'record_version_conflict', 'retryable', json('false'),
	   'details', (SELECT CASE WHEN r.version IS NULL
	        THEN json_object('reason', 'record_version_conflict', 'version', 0)
	        ELSE json_object('reason', 'record_version_conflict', 'version', r.version, 'blob', r.blob) END
	      FROM (SELECT (SELECT version FROM account_records WHERE user_id = ? AND record_id = ?) AS version,
	                   (SELECT blob FROM account_records WHERE user_id = ? AND record_id = ?) AS blob) r)))`

// RecordConflictArgs binds RecordConflictSQL.
func RecordConflictArgs(userID, recordID string) []interface{} {
	return []interface{}{userID, recordID, userID, recordID}
}
