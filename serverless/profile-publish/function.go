// profile-publish — handler for `profile.publish`. Stores one account's two
// profile ciphertexts, the `full` blob and the `card` blob. The server cannot read either: it checks what a
// gateway can check and a reader will check again.
//
// WHO: the account itself, finished, from a device that stands
// (RequireActiveDevice). The blobs name their signing device; it must be the
// calling device and an ACTIVE device of the roster's head (the key comes from
// `device_credentials`, never from the request). Both signatures verify
// (oh.VerifyProfileBlob), the pair is one publish (same epoch, version, signer),
// and the version is exactly the one this write creates. This is a liveness
// guard, not trust — a reader runs the whole reader rule against the owner's
// roster (profileBlob.ts) — but it stops an account's other holders, who can
// encrypt but cannot sign, from ever replacing the profile.
//
// COMPARE-AND-SET. The write lands only if `expected_version` is the stored
// version (0 when none) and `epoch` is the stored one or the next. A device that
// lost the race is answered `CONFLICT` / `profile_version` with the current
// version and epoch — the client re-reads, re-applies its change and sends
// again — and a bad epoch is `CONFLICT` / `profile_epoch`: two facts,
// two names. The check is in the commit's guard, so two publishes cannot both
// pass it.
//
// THE REQUEST KEY is the outbox row's nonce, and the digest covers the account
// and the nonce only: a retry rebuilds its blobs from the latest state
// ("seal at send"), so the bytes legitimately differ between sends of
// one write. A write that landed is answered as it was.
//
// NO CLOCK. `profiles` has no timestamp and `users.updated_at` does not move: a
// profile edit is not an activity signal. The event on the owner's own topic
// carries ids, never content.
//
// KEYRING. A rotation (`epoch` = the stored epoch + 1) carries the
// account's keyring sealed under the NEW root and writes it in the SAME commit as
// the new epoch: a profile at epoch e+1 beside a keyring still sealed under e's
// root would leave a new device unable to open it. An ordinary publish (and the
// first one) carries none and does not touch the keyring. The keyring has its own
// version, compared in the same guard: a lost race on it is `CONFLICT` /
// `keyring_version`, and nothing — not the epoch, not the profile — is written.
//
// ESCROW. Every commit that CREATES an epoch — the first publish (no
// stored epoch) and every rotation, the lost-epoch publish included — carries, when the
// account's chain commits a recovery key, the epoch's root sealed to the recovery key's escrow
// key, and writes it to `profile_escrows` in the SAME commit, under the same `applied`
// condition: escrow and epoch land together or neither does. A chain with no recovery key (an
// account made without recovery words) carries none. An ordinary publish carries none (the
// escrow moves only with the epoch). oramahost/profileescrow.go states the rule.
//
// SIGNER AT ITS ROSTER (reader rule step 2). The blobs name the
// roster version they are published under; it must be the account's roster head, checked
// before the commit and again in the commit's guard (`profile_roster_version_not_head`,
// CONFLICT, with the head: the client refreshes its roster and rebuilds). So a device cannot
// back-date a profile to a roster it was in once it has been removed. The commit also keeps the
// signing device's public keys (`profile_signer_keys`): a reader judging a signer the account
// removed afterwards needs them, and the revocation deletes the credential.
//
// AVATAR. The file the profile names is measured first (at most the sealed size of an
// avatar at AvatarMaxBytes, `stored_too_large` otherwise; `stored_object_not_visible` is
// retried) and claimed in the commit and the
// one it replaces is moved to the release owner (oh.SupersedeAvatarOps), which
// the unpin job lets go of. The server cannot read the picture, so the claim IS
// what the account shows (oramahost/avatarfiles.go).
package main

import (
	"encoding/base64"

	oh "anchat/serverless/oramahost"
)

const (
	// A blob is ~1.2 KB raw (header, 1040 of ciphertext, 64 of signature).
	maxBlobBase64 = 2048
	maxEpoch      = 0xffffffff
)

type avatarClaim struct {
	// The file the profile now shows ("" when it shows none). Bare or ipfs://.
	CID string `json:"cid"`
	// The file the profile showed in the version this one replaces.
	PrevCID string `json:"prev_cid"`
}

// keyringIn is the keyring a rotation carries: the version the writer expected
// (a pointer: 0 is an answer and absent is not), the suite it is sealed under and
// the ciphertext. The server cannot read it.
type keyringIn struct {
	ExpectedVersion *int64 `json:"expected_version"`
	Suite           int    `json:"suite"`
	Ciphertext      string `json:"ciphertext"`
}

type request struct {
	UserID string `json:"user_id"`
	// The outbox row's key (OutboxFlusher sets `nonce` on every op).
	Nonce string `json:"nonce"`
	// The device publishing: the blobs' signer, and a device that stands. The
	// outbox names it `sender_device_id`, as for every device-scoped write.
	DeviceID        string       `json:"sender_device_id"`
	ExpectedVersion *int64       `json:"expected_version"`
	Epoch           int64        `json:"epoch"`
	FullBlob        string       `json:"full_blob"`
	CardBlob        string       `json:"card_blob"`
	AvatarClaim     *avatarClaim `json:"avatar_claim"`
	Keyring         *keyringIn   `json:"keyring"`
	Escrow          *escrowIn    `json:"escrow"`
}

// escrowIn is the epoch's root sealed to the account's escrow key: the suite and the sealed
// bytes (base64 of exactly oh.ProfileEscrowSealedBytes). The server cannot read it.
type escrowIn struct {
	Suite  int    `json:"suite"`
	Sealed string `json:"sealed"`
}

// requestKey is what a retry must repeat: the account and the nonce.
type requestKey struct {
	UserID string `json:"user_id"`
	Nonce  string `json:"nonce"`
}

// current is the stored profile's position: 0, 0 when none.
type current struct {
	Epoch   int64 `json:"epoch"`
	Version int64 `json:"version"`
}

const readCurrentSQL = `SELECT COALESCE(MAX(epoch), 0) AS epoch, COALESCE(MAX(version), 0) AS version
  FROM profiles WHERE user_id = ?`

// guardSQL: the stored version is the one the writer expected, and the epoch is
// the stored one or the next. Read in the commit, so two writes cannot both pass.
const guardSQL = `(SELECT COALESCE(MAX(version), 0) FROM profiles WHERE user_id = ?) = ?
  AND ? IN ((SELECT COALESCE(MAX(epoch), 0) FROM profiles WHERE user_id = ?),
            (SELECT COALESCE(MAX(epoch), 0) FROM profiles WHERE user_id = ?) + 1)
  AND (SELECT COALESCE(MAX(roster_version), 0) FROM device_rosters WHERE user_id = ?) = ?`

// refusedSQL: the guard's refusal, built from the state it was refused on, each
// failing fact under its own name. The stored version is compared first.
const refusedSQL = `json_object('result', NULL, 'error', json_object(
	'code', 'CONFLICT',
	'message', CASE WHEN (SELECT COALESCE(MAX(roster_version), 0) FROM device_rosters WHERE user_id = ?) != ?
	                THEN 'profile_roster_version_not_head'
	                WHEN (SELECT COALESCE(MAX(version), 0) FROM profiles WHERE user_id = ?) = ?
	                THEN 'profile_epoch' ELSE 'profile_version' END,
	'retryable', json('false'),
	'details', json_object(
	  'reason', CASE WHEN (SELECT COALESCE(MAX(roster_version), 0) FROM device_rosters WHERE user_id = ?) != ?
	                 THEN 'profile_roster_version_not_head'
	                 WHEN (SELECT COALESCE(MAX(version), 0) FROM profiles WHERE user_id = ?) = ?
	                 THEN 'profile_epoch' ELSE 'profile_version' END,
	  'current_version', (SELECT COALESCE(MAX(version), 0) FROM profiles WHERE user_id = ?),
	  'current_epoch', (SELECT COALESCE(MAX(epoch), 0) FROM profiles WHERE user_id = ?),
	  'current_roster_version', (SELECT COALESCE(MAX(roster_version), 0) FROM device_rosters WHERE user_id = ?))))`

// guardWithKeyringSQL: the same guard, and the keyring is at the version the
// writer expected. Read in the commit, with the rest.
const guardWithKeyringSQL = guardSQL + `
  AND (SELECT COALESCE(MAX(version), 0) FROM profile_keyrings WHERE user_id = ?) = ?`

// refusedWithKeyringSQL names the failing fact in the order the guard states
// them: the profile's version, then its epoch, then the roster head, then the keyring's version.
const refusedWithKeyringSQL = `json_object('result', NULL, 'error', json_object(
	'code', 'CONFLICT',
	'message', CASE WHEN (SELECT COALESCE(MAX(version), 0) FROM profiles WHERE user_id = ?) != ? THEN 'profile_version'
	                WHEN NOT (? IN ((SELECT COALESCE(MAX(epoch), 0) FROM profiles WHERE user_id = ?),
	                                (SELECT COALESCE(MAX(epoch), 0) FROM profiles WHERE user_id = ?) + 1)) THEN 'profile_epoch'
	                WHEN (SELECT COALESCE(MAX(roster_version), 0) FROM device_rosters WHERE user_id = ?) != ?
	                THEN 'profile_roster_version_not_head'
	                ELSE 'keyring_version' END,
	'retryable', json('false'),
	'details', json_object(
	  'reason', CASE WHEN (SELECT COALESCE(MAX(version), 0) FROM profiles WHERE user_id = ?) != ? THEN 'profile_version'
	                 WHEN NOT (? IN ((SELECT COALESCE(MAX(epoch), 0) FROM profiles WHERE user_id = ?),
	                                 (SELECT COALESCE(MAX(epoch), 0) FROM profiles WHERE user_id = ?) + 1)) THEN 'profile_epoch'
	                 WHEN (SELECT COALESCE(MAX(roster_version), 0) FROM device_rosters WHERE user_id = ?) != ?
	                 THEN 'profile_roster_version_not_head'
	                 ELSE 'keyring_version' END,
	  'current_version', (SELECT COALESCE(MAX(version), 0) FROM profiles WHERE user_id = ?),
	  'current_epoch', (SELECT COALESCE(MAX(epoch), 0) FROM profiles WHERE user_id = ?),
	  'current_roster_version', (SELECT COALESCE(MAX(roster_version), 0) FROM device_rosters WHERE user_id = ?),
	  'current_keyring_version', (SELECT COALESCE(MAX(version), 0) FROM profile_keyrings WHERE user_id = ?))))`

// readKeyringVersionSQL: where the keyring stands, 0 when none.
const readKeyringVersionSQL = `SELECT COALESCE(MAX(version), 0) AS version FROM profile_keyrings WHERE user_id = ?`

// upsertSQL writes the two blobs; `applied` holds the statement back from a
// write whose guard refused.
const upsertSQL = `INSERT INTO profiles (user_id, epoch, version, full_blob, card_blob)
  SELECT ?, ?, ?, ?, ? WHERE `

const upsertTail = `
  ON CONFLICT(user_id) DO UPDATE SET
    epoch = excluded.epoch, version = excluded.version,
    full_blob = excluded.full_blob, card_blob = excluded.card_blob`

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.UserID == "" || req.DeviceID == "" || req.FullBlob == "" || req.CardBlob == "" {
		oh.AckError("VALIDATION_FAILED", "user_id, sender_device_id, full_blob and card_blob required", false)
		return
	}
	if req.ExpectedVersion == nil || *req.ExpectedVersion < 0 {
		oh.AckReason("VALIDATION_FAILED", "expected_version_required", false, nil)
		return
	}
	if req.Epoch < 1 || req.Epoch > maxEpoch {
		oh.AckReason("VALIDATION_FAILED", oh.ProfileRefusedEpochOutOfRange, false, nil)
		return
	}
	full, card, ok := decodeBlobs(req)
	if !ok {
		return
	}
	cid, prev, ok := avatarCIDs(req.AvatarClaim)
	if !ok {
		return
	}
	if !checkKeyringShape(req.Keyring) {
		return
	}
	if !checkEscrowShape(req.Escrow) {
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if caller != req.UserID {
		oh.AckError("AUTH_FORBIDDEN", "user_id must match caller", false)
		return
	}

	// Right after auth: a publish that landed and is sent again is
	// answered as it was.
	w, done := oh.BeginWrite("profile.publish", caller, req.Nonce, requestKey{req.UserID, req.Nonce})
	if done {
		return
	}
	if !oh.RequireActiveDevice(caller, req.DeviceID) {
		return
	}
	// The avatar file this profile claims is measured: larger than an avatar at its cap,
	// sealed, is refused for good; not yet visible on this node is retried.
	if cid != "" && !oh.AckStoredAtMost(cid, oh.AvatarMaxSealedBytes(), "avatar") {
		return
	}

	// The signing device's key, from its stored credential and only while it is
	// active in the head of the roster.
	pub, hasRecoveryKey, head, ok := signerKey(req.UserID, req.DeviceID)
	if !ok {
		return
	}
	version := *req.ExpectedVersion + 1
	rosterVersion, reason := checkBlobs(req.UserID, req.DeviceID, req.Epoch, version, full, card, pub)
	if reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}
	// The roster the blobs name is the head: a device cannot back-date a profile to a
	// roster it was in. A client whose roster is behind is told the head and rebuilds.
	if rosterVersion != head {
		oh.AckReason("CONFLICT", oh.ProfileRefusedRosterNotHead, false, map[string]interface{}{
			"current_roster_version": head})
		return
	}

	// The position the writer expected, read before the commit so a stale
	// writer is told where the profile stands without opening a transaction;
	// the commit's guard is what decides.
	var cur []current
	if !oh.DBQueryInto(readCurrentSQL, []interface{}{req.UserID}, &cur) || len(cur) != 1 {
		oh.AckError("STORAGE_ERROR", "could not read the stored profile", true)
		return
	}
	if cur[0].Version != *req.ExpectedVersion {
		oh.AckReason("CONFLICT", "profile_version", false, map[string]interface{}{
			"current_version": cur[0].Version, "current_epoch": cur[0].Epoch})
		return
	}
	if req.Epoch != cur[0].Epoch && req.Epoch != cur[0].Epoch+1 {
		oh.AckReason("CONFLICT", "profile_epoch", false, map[string]interface{}{
			"current_version": cur[0].Version, "current_epoch": cur[0].Epoch})
		return
	}

	// A rotation carries the keyring sealed under the new root; nothing else may.
	// The very first publish (no epoch yet) is not a rotation: its keyring, empty
	// at that point, is written by keyring.publish.
	rotation := cur[0].Epoch >= 1 && req.Epoch == cur[0].Epoch+1
	switch {
	case rotation && req.Keyring == nil:
		oh.AckReason("VALIDATION_FAILED", oh.ReasonKeyringRequiredForRotation, false, nil)
		return
	case !rotation && req.Keyring != nil:
		oh.AckReason("VALIDATION_FAILED", oh.ReasonKeyringNotAllowed, false, nil)
		return
	}
	// The escrow rides every commit that creates an epoch (the first publish too), on a chain
	// that commits a recovery key; never one that keeps the epoch (oh.EscrowRule).
	createsEpoch := cur[0].Epoch == 0 || req.Epoch == cur[0].Epoch+1
	if reason := oh.EscrowRule(createsEpoch, hasRecoveryKey, req.Escrow != nil); reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}
	var keyringVersion int64
	if rotation {
		var kr []struct {
			Version int64 `json:"version"`
		}
		if !oh.DBQueryInto(readKeyringVersionSQL, []interface{}{req.UserID}, &kr) || len(kr) != 1 {
			oh.AckError("STORAGE_ERROR", "could not read the stored keyring", true)
			return
		}
		if kr[0].Version != *req.Keyring.ExpectedVersion {
			oh.AckReason("CONFLICT", oh.ReasonKeyringVersion, false, map[string]interface{}{
				"current_version": cur[0].Version, "current_epoch": cur[0].Epoch,
				"current_keyring_version": kr[0].Version})
			return
		}
		keyringVersion = *req.Keyring.ExpectedVersion + 1
	}

	home := "user/" + req.UserID + "/profile"
	applied := w.Applied()
	change := []oh.DBOp{oh.Exec(upsertSQL+applied.SQL+upsertTail,
		append([]interface{}{req.UserID, req.Epoch, version, req.FullBlob, req.CardBlob}, applied.Args...)...)}
	change = append(change, avatarOps(w, req.UserID, cid, prev)...)
	change = append(change, oh.ProfileSignerKeysUpsertOp(applied, req.UserID, req.DeviceID))
	if rotation {
		change = append(change, oh.KeyringUpsertOp(applied, req.UserID, req.Epoch, keyringVersion,
			req.Keyring.Suite, req.Keyring.Ciphertext))
	}
	if req.Escrow != nil {
		change = append(change, oh.EscrowUpsertOp(applied, req.UserID, req.Epoch,
			req.Escrow.Suite, req.Escrow.Sealed))
	}

	eventData := map[string]interface{}{
		"user_id":          req.UserID,
		"epoch":            req.Epoch,
		"version":          version,
		"server_timestamp": oh.NowMillis(),
	}
	ids := map[string]string{"user_id": req.UserID}
	var owe []oh.DBOp
	if prev != "" && prev != cid {
		owe = w.OweRelease(oh.AvatarOwnerOfUser(req.UserID))
	}
	guard := oh.Cond{SQL: guardSQL, Args: []interface{}{
		req.UserID, *req.ExpectedVersion, req.Epoch, req.UserID, req.UserID, req.UserID, rosterVersion}}
	refused := oh.RefusedFrom(refusedSQL,
		req.UserID, rosterVersion, req.UserID, *req.ExpectedVersion,
		req.UserID, rosterVersion, req.UserID, *req.ExpectedVersion,
		req.UserID, req.UserID, req.UserID)
	if rotation {
		guard = oh.Cond{SQL: guardWithKeyringSQL, Args: append(guard.Args, req.UserID, *req.Keyring.ExpectedVersion)}
		refused = oh.RefusedFrom(refusedWithKeyringSQL,
			req.UserID, *req.ExpectedVersion, req.Epoch, req.UserID, req.UserID, req.UserID, rosterVersion,
			req.UserID, *req.ExpectedVersion, req.Epoch, req.UserID, req.UserID, req.UserID, rosterVersion,
			req.UserID, req.UserID, req.UserID, req.UserID)
	}
	w.Commit(oh.Write{
		Home:   home,
		Guard:  guard,
		Change: change,
		Event:  w.Event(home, "profile.updated", eventData, ids, 0),
		Owe:    owe,
		Taken:  taken,
	}, oh.Done(map[string]interface{}{"version": version}), refused)
}

// avatarOps are the claim of the file the profile now shows and the release of
// the one it replaced. Both only where the write applied.
func avatarOps(w oh.ClientWrite, userID, cid, prev string) []oh.DBOp {
	owner := oh.AvatarOwnerOfUser(userID)
	var ops []oh.DBOp
	if prev != "" && prev != cid {
		ops = append(ops, oh.SupersedeAvatarOps(prev, owner, w.Applied())...)
	}
	if cid != "" {
		ops = append(ops, oh.ReclaimAvatarOps(cid, owner, w.Applied())...)
	}
	return ops
}

// taken answers a change that broke a key: the profile row's (Change[0]) can
// only be a check; any after it is the avatar file's, held by another owner or a
// message (ClaimAvatarOps). Nothing was committed.
func taken(at int) bool {
	if at == 0 {
		oh.AckReason("CONFLICT", "taken", false, nil)
		return true
	}
	oh.AckReason("CONFLICT", "avatar_not_owned", false, nil)
	return true
}

// checkKeyringShape refuses a keyring a gateway can see is not one: no expected
// version, an unknown suite (by name), a body that is not base64 or is too large.
// It has answered when it returns false. A request without a keyring is fine.
func checkKeyringShape(k *keyringIn) bool {
	if k == nil {
		return true
	}
	if k.ExpectedVersion == nil || *k.ExpectedVersion < 0 {
		oh.AckReason("VALIDATION_FAILED", "keyring_expected_version_required", false, nil)
		return false
	}
	if reason := oh.KeyringRefusal(k.Suite, k.Ciphertext); reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return false
	}
	return true
}

// checkEscrowShape refuses an escrow a gateway can see is not one: an unknown suite (by name),
// a body that is not base64 of exactly the seal's size, a first byte that is not the suite. It
// has answered when it returns false. A request without an escrow is fine here; whether it must
// carry one is decided with the stored epoch and the chain (oh.EscrowRule).
func checkEscrowShape(e *escrowIn) bool {
	if e == nil {
		return true
	}
	if reason := oh.EscrowRefusal(e.Suite, e.Sealed); reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return false
	}
	return true
}

// decodeBlobs reads both blobs' base64. It has answered when ok is false.
func decodeBlobs(req request) (full, card []byte, ok bool) {
	if len(req.FullBlob) > maxBlobBase64 || len(req.CardBlob) > maxBlobBase64 {
		oh.AckReason("VALIDATION_FAILED", "blob_too_large", false, nil)
		return nil, nil, false
	}
	full, errF := base64.StdEncoding.DecodeString(req.FullBlob)
	card, errC := base64.StdEncoding.DecodeString(req.CardBlob)
	if errF != nil || errC != nil {
		oh.AckReason("VALIDATION_FAILED", oh.ProfileRefusedUnreadable, false, nil)
		return nil, nil, false
	}
	return full, card, true
}

// avatarCIDs normalises the claim: the file now shown and the one replaced, bare
// content ids. A value that names a file but is no content id is refused.
func avatarCIDs(c *avatarClaim) (cid, prev string, ok bool) {
	if c == nil {
		return "", "", true
	}
	for _, v := range []struct {
		raw string
		out *string
	}{{c.CID, &cid}, {c.PrevCID, &prev}} {
		if v.raw == "" {
			continue
		}
		*v.out = oh.AvatarCID(v.raw)
		if *v.out == "" {
			oh.AckReason("VALIDATION_FAILED", "avatar_not_a_content_id", false, nil)
			return "", "", false
		}
	}
	return cid, prev, true
}

// signerKey is the calling device's Ed25519 key, taken from the stored
// credential while the device is active in the roster's head, whether that
// head commits a recovery key (the escrow rule's input: a chain's recovery_pub
// never changes), and the head's roster version (the one the blobs must name).
// It has answered when ok is false. The credential's suite is not compared with the blobs': this
// build knows one suite, and VerifyProfileBlob refuses any other by name.
func signerKey(userID, deviceID string) ([]byte, bool, int64, bool) {
	chain, err := oh.LoadStoredChain(userID)
	if err != nil {
		oh.AckChainLoadError("profile.publish: chain lookup failed", err)
		return nil, false, 0, false
	}
	key, _, _, standing, err := oh.ActiveDeviceKey(chain.Head, userID, deviceID)
	if err != nil {
		oh.AckChainLoadError("profile.publish: device lookup failed", err)
		return nil, false, 0, false
	}
	switch standing {
	case "active":
		// An active device implies a head (ActiveDeviceKey answers not_active without one).
		return key, oh.HasRecoveryKey(chain.Head.Roster.RecoveryPub), chain.Head.Roster.RosterVersion, true
	case "expired":
		// A lapsed device speaks for nobody.
		oh.AckReason("AUTH_FORBIDDEN", oh.ReasonSignerExpired, false, nil)
	default:
		oh.AckReason("AUTH_FORBIDDEN", oh.ProfileRefusedSignerNotADevice, false, nil)
	}
	return nil, false, 0, false
}

// checkBlobs is the gateway's guard over the pair: each blob parses and verifies
// under the signer's key in its own slot, both name the calling device and this
// epoch, the pair is one publish, and its version is the one this write
// creates. Answers the roster version the pair names, and "" when the pair is
// admissible, else the reason.
func checkBlobs(userID, deviceID string, epoch, version int64, full, card, pub []byte) (int64, string) {
	fh, err := oh.VerifyProfileBlob(userID, oh.ProfileTierFull, full, pub)
	if err != nil {
		return 0, reasonOf(err)
	}
	ch, err := oh.VerifyProfileBlob(userID, oh.ProfileTierCard, card, pub)
	if err != nil {
		return 0, reasonOf(err)
	}
	if err := oh.ProfilePairAgrees(fh, ch); err != nil {
		return 0, reasonOf(err)
	}
	if fh.SignerDeviceID != deviceID || fh.Epoch != epoch {
		return 0, oh.ProfileRefusedNotThisRequest
	}
	if fh.Version != version {
		return 0, oh.ProfileRefusedVersionNotNext
	}
	return fh.RosterVersion, ""
}

func reasonOf(err error) string {
	if e, ok := err.(*oh.ProfileBlobError); ok {
		return e.Reason
	}
	return oh.ProfileRefusedUnreadable
}
