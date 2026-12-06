package oramahost

import (
	"encoding/base64"
	"encoding/json"
)

// A PROFILE'S SIGNER, JUDGED AT THE ROSTER IT WAS PUBLISHED UNDER (migration 0274 `profile_signer_keys`).
//
// A profile blob (format 2) names its signing device AND the roster version it was published
// under — the account's roster head at the publish, which `profile.publish` checks in its
// commit's guard, so no device can back-date one. A reader accepts the signer if the verified
// chain lists it at that version; a device removed later is then still a valid signer of what
// it published before its removal, and one that publishes after it is not (it is not listed at
// the head the publish must name).
//
// For a signer ACTIVE at the head the reader needs nothing new: its credential is served. For a
// signer that is not — REVOKED (the revocation deleted the credential) or still listed and LAPSED
// (a lapsed credential is served to nobody, `PEER_DEVICE_EXPIRED`) — it needs the
// device's three public keys (the roster entry commits to their hash, `keys_hash`), and the links
// from the blob's version to the head, to prove the link at that version is part of the chain it
// verified. The publish keeps the signer's public keys beside the profile
// (ProfileSignerKeysUpsertOp); the profile reads (`profile.fetch`, `door.profile`,
// `profile.escrow-fetch`) attach them and the links as `signer_evidence` for such a signer — a
// transport, never an authority: every byte is judged on the device against the head it
// verified, and the device decides for itself whether the signer is active at that head.

// ProfileSignerKeysUpsertOp copies the signing device's public keys from its credential into
// `profile_signer_keys`, only where `applied` holds the write back from a refused guard. One row
// per account: the next publish overwrites it.
func ProfileSignerKeysUpsertOp(applied Cond, userID, deviceID string) DBOp {
	return Exec(`INSERT INTO profile_signer_keys (user_id, device_id, suite, ed25519_pub, x25519_pub, mlkem_pub)
  SELECT c.user_id, c.device_id, c.suite, c.ed25519_pub, c.x25519_pub, c.mlkem_pub
    FROM device_credentials c
   WHERE c.user_id = ? AND c.device_id = ? AND `+applied.SQL+`
  ON CONFLICT(user_id) DO UPDATE SET
    device_id = excluded.device_id, suite = excluded.suite, ed25519_pub = excluded.ed25519_pub,
    x25519_pub = excluded.x25519_pub, mlkem_pub = excluded.mlkem_pub`,
		append([]interface{}{userID, deviceID}, applied.Args...)...)
}

// retiredSignerKeysSQL: the kept signer keys of the accounts asked, where the signer is not
// active: revoked, or holding no credential that has not lapsed. A signer with a
// live credential needs none (the reader takes its credential).
// MUTATION: the lapsed half dropped — a listed, lapsed signer's profile is unreadable, and no
// sibling can sign the removal that would prune it.
const retiredSignerKeysSQL = `SELECT k.user_id, k.device_id, k.suite, k.ed25519_pub, k.x25519_pub, k.mlkem_pub
  FROM profile_signer_keys k
 WHERE k.user_id IN (SELECT value FROM json_each(?))
   AND (EXISTS (SELECT 1 FROM revoked_devices r WHERE r.user_id = k.user_id AND r.device_id = k.device_id)
        OR NOT EXISTS (SELECT 1 FROM device_credentials c
                        WHERE c.user_id = k.user_id AND c.device_id = k.device_id
                          AND c.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`

// signerLinksSQL: the links from the blob's roster version up, at most RosterChainMaxLinks. A
// reader whose head is further away than that cannot prove the link and refuses by name.
const signerLinksSQL = `SELECT roster_version, roster_blob, account_sig, cosig
  FROM device_rosters WHERE user_id = ? AND roster_version >= ?
 ORDER BY roster_version ASC LIMIT ?`

type retiredSignerRow struct {
	UserID     string `json:"user_id"`
	DeviceID   string `json:"device_id"`
	Suite      int64  `json:"suite"`
	Ed25519Pub string `json:"ed25519_pub"`
	X25519Pub  string `json:"x25519_pub"`
	MlkemPub   string `json:"mlkem_pub"`
}

// ProfileSignerEvidence is the `signer_evidence` of each served profile whose signer is not
// active (revoked, or listed and lapsed), keyed by account: the signer's public keys and the links from the blob's roster
// version up. `fullBlobs` maps an account to its stored `full` blob (base64). ok=false: a read
// failed (the caller answers STORAGE_ERROR); a blob that does not parse gets no evidence (the
// reader refuses it on its own).
func ProfileSignerEvidence(fullBlobs map[string]string) (map[string]map[string]interface{}, bool) {
	out := map[string]map[string]interface{}{}
	if len(fullBlobs) == 0 {
		return out, true
	}
	ids := make([]string, 0, len(fullBlobs))
	for id := range fullBlobs {
		ids = append(ids, id)
	}
	list, err := json.Marshal(ids)
	if err != nil {
		return nil, false
	}
	var rows []retiredSignerRow
	if !DBQueryInto(retiredSignerKeysSQL, []interface{}{string(list)}, &rows) {
		return nil, false
	}
	for _, r := range rows {
		raw, err := base64.StdEncoding.DecodeString(fullBlobs[r.UserID])
		if err != nil {
			continue
		}
		h, err := ParseProfileBlob(raw)
		if err != nil || h.SignerDeviceID != r.DeviceID {
			continue
		}
		var links []RosterLinkRow
		if !DBQueryInto(signerLinksSQL, []interface{}{r.UserID, h.RosterVersion, RosterChainMaxLinks}, &links) {
			return nil, false
		}
		served, ok := servedLinks(links)
		if !ok {
			continue
		}
		out[r.UserID] = map[string]interface{}{
			"device_id":   r.DeviceID,
			"suite":       r.Suite,
			"ed25519_pub": r.Ed25519Pub,
			"x25519_pub":  r.X25519Pub,
			"mlkem_pub":   r.MlkemPub,
			"links":       served,
		}
	}
	return out, true
}
