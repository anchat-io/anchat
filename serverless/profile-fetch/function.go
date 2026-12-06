// profile-fetch — handler for `profile.fetch`. Serves the two profile
// ciphertexts of the accounts the caller is related to. Read-only.
//
// ACCESS IS A KEY, NOT A PERMISSION CHECK — the permission check is the second
// gate, never the only one. The relation is KeyAccess (keyaccess.go):
// the caller itself, or an account it shares a conversation with. A caller with
// access receives BOTH ciphertexts and opens the one it holds a key for; the
// server cannot read either and never needs to know which.
//
// FOUR STATUSES, FOUR FACTS, ONE REPRESENTATION EACH:
//
//	ok             the profile, at a version the caller does not hold
//	up_to_date     the caller's `have` version is the stored one (no bytes)
//	not_published  related, and the owner has not published
//	no_access      not related — and a nonexistent id, in THE SAME BYTES
//
// An unrelated id and an unknown one are one answer on purpose: this is no
// way to learn whether an account exists. Ids are UUIDs and no longer
// harvestable; the batch is bounded at 50 and the gateway rate-limits the rest.
package main

import (
	"encoding/json"

	oh "anchat/serverless/oramahost"
)

const maxIDs = 50

type request struct {
	UserIDs []string `json:"user_ids"`
	// What the caller already holds: the version it applied, by id.
	Have map[string]int64 `json:"have"`
}

// Statuses, as the client reads them.
const (
	statusOK           = "ok"
	statusUpToDate     = "up_to_date"
	statusNotPublished = "not_published"
	statusNoAccess     = "no_access"
)

type profileRow struct {
	UserID   string `json:"user_id"`
	Epoch    int64  `json:"epoch"`
	Version  int64  `json:"version"`
	FullBlob string `json:"full_blob"`
	CardBlob string `json:"card_blob"`
}

// readSQL: the stored profiles of a bound list of ids, read on the leader (a
// follower behind a publish would answer `not_published` for a profile that is
// there).
const readSQL = `SELECT user_id, epoch, version, full_blob, card_blob
  FROM profiles WHERE user_id IN (SELECT value FROM json_each(?))`

// entry is one id's answer. The fields are omitted, never null, when they do
// not apply: `no_access` and `not_published` carry nothing but the id and the
// status.
type entry struct {
	UserID   string `json:"user_id"`
	Status   string `json:"status"`
	Epoch    *int64 `json:"epoch,omitempty"`
	Version  *int64 `json:"version,omitempty"`
	FullBlob string `json:"full_blob,omitempty"`
	CardBlob string `json:"card_blob,omitempty"`
	// What a reader needs to judge a signer not active at the head (oh.ProfileSignerEvidence): its
	// public keys and the links from the blob's roster version
	// up. Only on an `ok` entry whose signer is revoked or listed and lapsed.
	SignerEvidence map[string]interface{} `json:"signer_evidence,omitempty"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	ids, ok := distinctIDs(req.UserIDs)
	if !ok {
		oh.AckReason("VALIDATION_FAILED", "user_ids_required", false,
			map[string]interface{}{"max": maxIDs})
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	related, ok := oh.KeyAccessAmong(caller, ids)
	if !ok {
		oh.AckRelationUnreadable()
		return
	}
	var readable []string
	for _, id := range ids {
		if related[id] {
			readable = append(readable, id)
		}
	}
	rows := map[string]profileRow{}
	if len(readable) > 0 {
		list, err := json.Marshal(readable)
		if err != nil {
			oh.AckError("SERVER_ERROR", "could not encode the ids", false)
			return
		}
		var got []profileRow
		if !oh.DBQueryInto(readSQL, []interface{}{string(list)}, &got) {
			oh.AckError("STORAGE_ERROR", "could not read the profiles", true)
			return
		}
		for _, r := range got {
			rows[r.UserID] = r
		}
	}
	out := answer(ids, related, rows, req.Have)
	blobs := map[string]string{}
	for _, e := range out {
		if e.Status == statusOK {
			blobs[e.UserID] = e.FullBlob
		}
	}
	evidence, ok := oh.ProfileSignerEvidence(blobs)
	if !ok {
		oh.AckError("STORAGE_ERROR", "could not read the profiles' signers", true)
		return
	}
	for i := range out {
		if ev, has := evidence[out[i].UserID]; has {
			out[i].SignerEvidence = ev
		}
	}
	oh.AckOk(map[string]interface{}{"profiles": out})
}

// distinctIDs is the ids once each, in the order asked; false for none, too
// many, or an empty id.
func distinctIDs(in []string) ([]string, bool) {
	if len(in) == 0 || len(in) > maxIDs {
		return nil, false
	}
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, id := range in {
		if id == "" {
			return nil, false
		}
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	return out, true
}

// answer is one entry per id, in the order asked.
func answer(ids []string, related map[string]bool, rows map[string]profileRow, have map[string]int64) []entry {
	out := make([]entry, 0, len(ids))
	for _, id := range ids {
		if !related[id] {
			out = append(out, entry{UserID: id, Status: statusNoAccess})
			continue
		}
		r, stored := rows[id]
		if !stored {
			out = append(out, entry{UserID: id, Status: statusNotPublished})
			continue
		}
		epoch, version := r.Epoch, r.Version
		if held, has := have[id]; has && held == version {
			out = append(out, entry{UserID: id, Status: statusUpToDate, Epoch: &epoch, Version: &version})
			continue
		}
		out = append(out, entry{UserID: id, Status: statusOK, Epoch: &epoch, Version: &version,
			FullBlob: r.FullBlob, CardBlob: r.CardBlob})
	}
	return out
}
