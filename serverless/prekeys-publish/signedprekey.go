// The signed-prekey half of `prekeys.publish`: the compare-and-set on the
// device's rotation number.
package main

import (
	oh "anchat/serverless/oramahost"
)

// signedPrekeyStatements is what a signed prekey adds to a publish: its four
// statements and the read-back of the mark.
const signedPrekeyStatements = 5

// markReadSQL reads the device's mark — the newest accepted pair. Exactly one
// row stands per device (the commit that accepts a pair deletes the older
// ones), so no ordering is needed.
const markReadSQL = `SELECT spk_id, spk_seq, accepted_at
	   FROM signed_prekey_marks WHERE user_id = ? AND device_id = ? LIMIT 1`

// mark is a row of signed_prekey_marks.
type mark struct {
	SpkID      string `json:"spk_id"`
	SpkSeq     int64  `json:"spk_seq"`
	AcceptedAt string `json:"accepted_at"`
}

// staleAgainstMark reads the mark before anything is written. ok=false means
// the read failed and the error was answered. A non-nil mark means this pair
// is not above it: the number is already taken (by this very pair, which is a
// retry and not stale, or by another).
func staleAgainstMark(userID, deviceID string, spk *signedPrekey) (*mark, bool) {
	var rows []mark
	if !oh.DBQueryInto(markReadSQL, []interface{}{userID, deviceID}, &rows) {
		oh.AckError("STORAGE_ERROR", "signed prekey mark lookup failed", true)
		return nil, false
	}
	if len(rows) == 0 || rows[0].SpkSeq < spk.SpkSeq || rows[0].SpkID == spk.SpkID {
		return nil, true
	}
	return &rows[0], true
}

// refuseStale answers a rotation that is not above the device's mark. FINAL:
// the same pair would be refused again, and a number cannot be taken back. It
// names the mark it lost to, so the device can draw above it (a restored
// backup, a second install) instead of guessing.
func refuseStale(held *mark) {
	oh.AckReason("CONFLICT", "spk_seq_stale", false, map[string]interface{}{
		"high_water":    held.SpkSeq,
		"high_water_id": held.SpkID,
	})
}

// signedPrekeyOps is the pair's four statements, each held to the mark:
//
//  1. The compare-and-set. The mark is inserted only if this number is above
//     the device's highest; rows_affected 1 is "accepted now". Retrying a pair
//     that already stands changes nothing (its number is not above itself).
//  2. The pair's public halves, its suite and its advertised session suites
//     (migration 0290), only while the mark names this pair (an
//     accepted pair or its own retry — never a refused one).
//  3. Every other pair of the device, deleted: the server keeps only the
//     current signed prekey. Guarded by the mark naming this pair, so a
//     refused publish deletes nothing.
//  4. Every older mark, deleted, for the same reason: one row per device.
func signedPrekeyOps(userID, deviceID string, spk *signedPrekey, createdAt string) []oh.DBOp {
	return []oh.DBOp{
		oh.Exec(
			`INSERT INTO signed_prekey_marks (user_id, device_id, spk_id, spk_seq, accepted_at)
			 SELECT ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
			  WHERE ? > COALESCE((SELECT MAX(spk_seq) FROM signed_prekey_marks
			                       WHERE user_id = ? AND device_id = ?), 0)`,
			userID, deviceID, spk.SpkID, spk.SpkSeq,
			spk.SpkSeq, userID, deviceID,
		),
		oh.Exec(
			`INSERT OR IGNORE INTO user_signed_prekeys
			   (user_id, device_id, spk_id, x25519_spk_pub, mlkem_spk_pub, device_sig, created_at, suite, session_suites)
			 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
			  WHERE EXISTS (SELECT 1 FROM signed_prekey_marks
			                 WHERE user_id = ? AND device_id = ? AND spk_id = ?)`,
			userID, deviceID, spk.SpkID,
			spk.X25519SpkPub, spk.MlkemSpkPub, spk.DeviceSig, createdAt, spk.Suite, spk.SessionSuites,
			userID, deviceID, spk.SpkID,
		),
		oh.Exec(
			`DELETE FROM user_signed_prekeys
			  WHERE user_id = ? AND device_id = ? AND spk_id != ?
			    AND EXISTS (SELECT 1 FROM signed_prekey_marks
			                 WHERE user_id = ? AND device_id = ? AND spk_id = ?)`,
			userID, deviceID, spk.SpkID,
			userID, deviceID, spk.SpkID,
		),
		oh.Exec(
			`DELETE FROM signed_prekey_marks
			  WHERE user_id = ? AND device_id = ? AND spk_id != ? AND spk_seq < ?`,
			userID, deviceID, spk.SpkID, spk.SpkSeq,
		),
	}
}

// verdict is what a publish of a signed prekey became.
type verdict struct {
	// fresh: this commit accepted the pair. False: an earlier delivery of the
	// same pair had (a retry), and the answer repeats what it was told.
	fresh bool
	mark  mark
}

// signedPrekeyVerdict reads the commit's own read-back of the mark. A mark
// that names another pair means a number at or above this one got in first
// between the pre-check and the commit: answered as the stale refusal it is.
// ok=false means the answer was an error already.
func signedPrekeyVerdict(spk *signedPrekey, result oh.DBTransactionResult, markIndex, readIndex int) (verdict, bool) {
	var out verdict
	if readIndex < 0 || readIndex >= len(result.Results) || len(result.Results[readIndex].Rows) == 0 {
		oh.AckError("STORAGE_ERROR", "signed prekey mark was not read back", true)
		return out, false
	}
	row := result.Results[readIndex].Rows[0]
	out.mark.SpkID, _ = row["spk_id"].(string)
	out.mark.AcceptedAt, _ = row["accepted_at"].(string)
	if seq, ok := row["spk_seq"].(float64); ok {
		out.mark.SpkSeq = int64(seq)
	}
	if out.mark.SpkID != spk.SpkID {
		refuseStale(&out.mark)
		return out, false
	}
	out.fresh = markIndex < len(result.Results) && result.Results[markIndex].RowsAffected > 0
	return out, true
}
