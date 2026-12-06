// directory-find — handler for `directory.find`, the second half of a private
// lookup.
//
// The searcher computed each name's directory tag from its evaluate
// (directory-evaluate) and asks for the account's SEALED INTRO RECORD by it.
// The record opens only under a key derived from the name's y, so only someone
// who knows the name can read it: the user id, the intro door, the signing
// device. The server stores and answers ciphertext it cannot open.
//
// SAME BYTES WHATEVER THE ANSWER. Each `records[i]` is exactly
// oh.IntroRecordBytes (2048): the stored record, or 2048 fresh random bytes
// when the tag matches no account, the account is not live (unfinished or
// vanished), the name's account is Invite Only (the username form; a pair code
// reaches it, that is what a code is for), or the account published no record
// of that form. The client tells them apart only by opening. The server cannot
// apply "blocked you" any more: it does not know the searcher.
//
// PAID WITH THE EVALUATE'S TOKEN. One lookup token = one evaluate + one find:
// the token must have been evaluated within oh.LookupFindWindowMin minutes
// (LOOKUP_TOKEN_NOT_EVALUATED otherwise) and not have paid a find yet
// (LOOKUP_TOKEN_SPENT). A tag cannot be guessed without the directory key, so
// the find needs no token of its own to stop guessing; it takes the evaluate's
// so that a known tag cannot be read again and again for free (watching an
// account's record change). The token's output is not evaluated again: only an
// evaluate that verified it recorded its hash.
//
// The records are read before the find is claimed, so a failed read costs
// nothing; the claim is one conditional statement, so two finds with one token
// cannot both be answered.
//
// LOGGING: steps only. Never a tag, a record, a token or an account id: a tag
// beside a minute is "someone looked up B".
package main

import (
	"crypto/rand"
	"encoding/base64"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	LookupToken *oh.LookupToken `json:"lookup_token"`
	Tags        []string        `json:"tags"`
}

const (
	// spentSQL: the token's evaluate, as directory-evaluate recorded it.
	spentSQL = `SELECT evaluated_min, finds FROM lookup_spent WHERE token_hash = ?`

	// recordSQL: the record a tag reaches. A username tag reaches the username
	// record of a live account that is not Invite Only; a pair-code tag reaches
	// the code record of a live account. The two tags are of different inputs
	// (the form is part of x), so at most one branch matches. The arguments: the
	// username form and the tag, the code form and the tag.
	//
	// A SUSPENDED account is answered in both branches as a
	// tag with no account (oh.AccountNotSuspendedSQL): a searcher is a stranger
	// and learns nothing of a suspension, and the hiding costs no query more.
	recordSQL = `SELECT r.blob FROM users u
	   JOIN directory_records r ON r.user_id = u.user_id AND r.form = ?
	   LEFT JOIN user_settings us ON us.user_id = u.user_id
	  WHERE u.username_tag = ?
	    AND u.is_active = 1
	    AND u.deleted_at IS NULL
	    AND (us.invite_only_enabled IS NULL OR us.invite_only_enabled = 0)
	    AND ` + oh.AccountNotSuspendedSQL + `
	 UNION ALL
	 SELECT r.blob FROM user_settings us
	   JOIN users u ON u.user_id = us.user_id
	   JOIN directory_records r ON r.user_id = us.user_id AND r.form = ?
	  WHERE us.invite_code_tag = ?
	    AND u.is_active = 1
	    AND u.deleted_at IS NULL
	    AND ` + oh.AccountNotSuspendedSQL + `
	 LIMIT 1`

	// claimSQL takes the token's one find: evaluated within the window, no find
	// yet. rows_affected 1 is this find's; 0 is another's that came first.
	claimSQL = `UPDATE lookup_spent SET finds = finds + 1
	 WHERE token_hash = ? AND finds = 0 AND evaluated_min > ?`
)

type spentRow struct {
	EvaluatedMin int64 `json:"evaluated_min"`
	Finds        int64 `json:"finds"`
}

type recordRow struct {
	Blob string `json:"blob"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	epoch, nonce, _, ok := oh.ParseLookupToken(req.LookupToken)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "lookup_token", false, nil)
		return
	}
	if !validTags(req.Tags) {
		oh.AckReason("VALIDATION_FAILED", "tags", false, nil)
		return
	}
	hash := introvoprf.TokenHash(introvoprf.LookupTokenInput(epoch, nonce))
	nowMin := oh.NowMinute()
	since := nowMin - oh.LookupFindWindowMin

	// One batch, read from the leader (the default): the spend was written by
	// the evaluate a moment ago.
	var spends []spentRow
	ops := []oh.DBOp{oh.Query(spentSQL, hash)}
	dests := []interface{}{&spends}
	found := make([][]recordRow, len(req.Tags))
	for i, tag := range req.Tags {
		ops = append(ops, oh.Query(recordSQL, oh.DirectoryFormUsername, tag, oh.DirectoryFormCode, tag))
		dests = append(dests, &found[i])
	}
	if err := oh.DBQueryBatchInto(ops, dests); err != nil {
		oh.AckDBError("directory-find: step:read", err)
		return
	}
	if len(spends) == 0 || spends[0].EvaluatedMin <= since {
		oh.AckError("LOOKUP_TOKEN_NOT_EVALUATED", "the lookup token was not evaluated in the last minutes", false)
		return
	}
	if spends[0].Finds > 0 {
		oh.AckError("LOOKUP_TOKEN_SPENT", "the lookup token is spent", false)
		return
	}
	records, ok := answer(found)
	if !ok {
		return
	}
	res, err := oh.DBTransaction([]oh.DBOp{oh.Exec(claimSQL, hash, since)})
	if err != nil {
		oh.AckDBError("directory-find: step:claim", err)
		return
	}
	if len(res.Results) != 1 {
		oh.LogError("directory-find: step:claim malformed envelope")
		oh.AckError("STORAGE_ERROR", "the find was not confirmed", true)
		return
	}
	if res.At(0).RowsAffected != 1 {
		oh.AckError("LOOKUP_TOKEN_SPENT", "the lookup token is spent", false)
		return
	}
	oh.AckOk(map[string]interface{}{"records": records})
}

// validTags: one or two tags (one per form a lookup asks), each a directory
// tag's form, not the same tag twice.
func validTags(tags []string) bool {
	if len(tags) < 1 || len(tags) > oh.LookupMaxForms {
		return false
	}
	for i, tag := range tags {
		if !oh.IsDirectoryTag(tag) || (i == 1 && tags[0] == tag) {
			return false
		}
	}
	return true
}

// answer is each tag's IntroRecordBytes: the stored record, or random bytes of
// the same size. A stored record of another size was never written by
// directory-publish (it refuses one): it is a defect, said, never answered.
// On a failure it has answered.
func answer(found [][]recordRow) ([]string, bool) {
	out := make([]string, len(found))
	for i, rows := range found {
		if len(rows) == 0 {
			noise := make([]byte, oh.IntroRecordBytes)
			if _, err := rand.Read(noise); err != nil {
				oh.LogError("directory-find: step:noise")
				oh.AckError("SERVER_ERROR", "the system's randomness failed", false)
				return nil, false
			}
			out[i] = base64.StdEncoding.EncodeToString(noise)
			continue
		}
		raw, err := base64.StdEncoding.Strict().DecodeString(rows[0].Blob)
		if err != nil || len(raw) != oh.IntroRecordBytes {
			oh.LogError("directory-find: step:record malformed row")
			oh.AckError("SERVER_ERROR", "a stored record is malformed", false)
			return nil, false
		}
		out[i] = rows[0].Blob
	}
	return out, true
}
