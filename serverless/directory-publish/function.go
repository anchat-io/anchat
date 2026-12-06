// directory-publish — handler for `directory.publish`.
//
// An account makes itself findable by publishing a SEALED INTRO RECORD per form
// ("username", "code"): the user id, its current intro door and the signing
// device, sealed under a key derived from the name's directory output y, so
// only someone who knows the name opens it (directory-find answers it to any
// lookup of the tag).
//
// ANY DEVICE OF THE ACCOUNT PUBLISHES: the device that
// makes a change the directory depends on — a pair-code rotation, a rename —
// publishes the record it changed once the server accepted the change, and the
// primary republishes at every intro-door rotation. The primary is no longer
// the one writer: it may be closed, or on another account, for days.
//
// THE SERVER ORDERS THE RECORDS BY WHAT IT HOLDS, NEVER BY ARRIVAL. A request
// names the tag the record was sealed for and the expiry of the intro door it
// names (`door_min`). The record is stored only while that tag is the account's
// CURRENT tag of its form (`users.username_tag`, `user_settings.invite_code_tag`)
// and, for the tag already stored, only with a later door. Anything else is
// `DIRECTORY_RECORD_STALE` (final): a device whose view lags, or two devices
// publishing the same state, cannot put an older record over a newer one. The
// check and the write are one statement.
//
// Nothing deletes a record but the account's vanish. Invite Only removes
// nothing: directory-find skips the username record of an Invite Only account, and a record for a name or a code the server replaced is reached
// by no tag.
//
// The server stores the record whole and cannot open it: it holds the tag (the
// users row's), the ciphertext and the minutes — no intro token, no name. Every
// record is exactly oh.IntroRecordBytes, so a find's answer is one size
// whatever it holds; another size is VALIDATION_FAILED `blob_size`.
//
// The caller is a finished account whose device stands (registered and bound to
// this session): a record is the account's own, published by one of its
// devices.
//
// Logging: steps only, never a record.
package main

import (
	"encoding/base64"

	oh "anchat/serverless/oramahost"
)

type record struct {
	Form    string `json:"form"`
	Blob    string `json:"blob"`
	Tag     string `json:"tag"`
	DoorMin int64  `json:"door_min"`
}

type request struct {
	Record *record `json:"record"`
}

// The record's write, one statement per form (the current tag is read from the
// form's own table): stored while `tag` is the account's current tag of the
// form, and over a held record only when that one is for another tag, carries
// no version (from before migration 0306), or names an earlier door. Arguments:
// user, form, blob, minute, tag, door_min, then the tag and the user again.
const (
	storeUsernameSQL = `INSERT INTO directory_records (user_id, form, blob, updated_min, tag, door_min)
	 SELECT ?, ?, ?, ?, ?, ?
	  WHERE ? = (SELECT username_tag FROM users WHERE user_id = ? AND deleted_at IS NULL)
	 ON CONFLICT(user_id, form) DO UPDATE SET
	   blob = excluded.blob, updated_min = excluded.updated_min,
	   tag = excluded.tag, door_min = excluded.door_min
	 WHERE directory_records.tag IS NOT excluded.tag
	    OR directory_records.door_min IS NULL
	    OR directory_records.door_min < excluded.door_min`
	storeCodeSQL = `INSERT INTO directory_records (user_id, form, blob, updated_min, tag, door_min)
	 SELECT ?, ?, ?, ?, ?, ?
	  WHERE ? = (SELECT invite_code_tag FROM user_settings WHERE user_id = ?)
	 ON CONFLICT(user_id, form) DO UPDATE SET
	   blob = excluded.blob, updated_min = excluded.updated_min,
	   tag = excluded.tag, door_min = excluded.door_min
	 WHERE directory_records.tag IS NOT excluded.tag
	    OR directory_records.door_min IS NULL
	    OR directory_records.door_min < excluded.door_min`
)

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
	r := req.Record
	if r == nil || !oh.IsDirectoryForm(r.Form) {
		oh.AckReason("VALIDATION_FAILED", "form", false, nil)
		return
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(r.Blob)
	if err != nil {
		oh.AckReason("VALIDATION_FAILED", "blob", false, nil)
		return
	}
	if len(raw) != oh.IntroRecordBytes {
		oh.AckReason("VALIDATION_FAILED", "blob_size", false, nil)
		return
	}
	if !validTag(r.Tag) {
		oh.AckReason("VALIDATION_FAILED", "tag", false, nil)
		return
	}
	if r.DoorMin <= 0 {
		oh.AckReason("VALIDATION_FAILED", "door_min", false, nil)
		return
	}
	if _, ok := oh.RequireOwnActiveDevice(caller); !ok {
		return
	}
	sql := storeCodeSQL
	if r.Form == oh.DirectoryFormUsername {
		sql = storeUsernameSQL
	}
	res, err := oh.DBTransaction([]oh.DBOp{
		oh.Exec(sql, caller, r.Form, r.Blob, oh.NowMinute(), r.Tag, r.DoorMin, r.Tag, caller),
	})
	if err != nil {
		oh.AckDBError("directory-publish: step:write", err)
		return
	}
	if len(res.Results) != 1 {
		oh.LogError("directory-publish: step:write malformed envelope")
		oh.AckError("STORAGE_ERROR", "the record was not confirmed", true)
		return
	}
	if res.At(0).RowsAffected != 1 {
		// Not the account's current tag of the form, or a record at least as new
		// held for it: the server keeps what it has.
		oh.LogInfo("directory-publish: step:stale form=" + r.Form)
		oh.AckReason("DIRECTORY_RECORD_STALE", "directory_record_stale", false, nil)
		return
	}
	oh.AckOk(map[string]interface{}{})
}

// validTag: a directory tag, 64 lowercase hex characters (hex SHA-256).
func validTag(t string) bool {
	if len(t) != 64 {
		return false
	}
	for _, c := range t {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}
