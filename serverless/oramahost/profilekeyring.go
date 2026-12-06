package oramahost

import "encoding/base64"

// THE OWN-DEVICE KEYRING, AS THE GATEWAY SEES IT (migration 0169 `profile_keyrings`).
//
// One ciphertext per account that holds every profile key other accounts have
// granted its devices. The server cannot read it: the devices seal it under
// HKDF(the current profile root, "anchat-profile-keyring-v1"), padded, with the
// cipher suite bound inside the sealed bytes. What the gateway checks is what a
// gateway can check — a known suite, a size, a base64 body — and it keeps the
// two numbers a compare-and-set needs (`version`, `epoch`).
//
// It is written by `keyring.publish` (the ordinary change) and, on a rotation,
// by `profile.publish` in the SAME commit as the new epoch: a profile at epoch
// e+1 with a keyring still sealed under e's root would leave a new device unable
// to open it.

const (
	// MaxKeyringBase64 bounds the ciphertext as the request carries it. A keyring
	// of a few thousand contacts is far below this; it keeps one write inside the
	// database's body limit with room for the rest of the commit.
	MaxKeyringBase64 = 1400000
	// A keyring ciphertext is a nonce, a tag and at least one padded block.
	minKeyringBytes = 24 + 16 + 1
)

// Why a keyring write was refused, named in `details.reason`.
const (
	ReasonKeyringVersion = "keyring_version"
	ReasonKeyringEpoch   = "keyring_epoch"
	// A rotation (profile.publish at epoch+1) carries the keyring sealed under the
	// new root; an ordinary publish carries none.
	ReasonKeyringRequiredForRotation = "keyring_required_for_rotation"
	ReasonKeyringNotAllowed          = "keyring_not_allowed"
	ReasonKeyringUnreadable          = "keyring_unreadable"
	ReasonKeyringTooLarge            = "keyring_too_large"
)

// KeyringRefusal checks a keyring as a request carries it: the suite is known
// (refused BY NAME, never as a decrypt error — it is a fact about this build),
// the ciphertext is base64 of a plausible size. "" when it is admissible, else
// the reason.
func KeyringRefusal(suite int, ciphertext string) string {
	if reason := ProfileSuiteRefusal(suite); reason != "" {
		return reason
	}
	if len(ciphertext) > MaxKeyringBase64 {
		return ReasonKeyringTooLarge
	}
	raw, err := base64.StdEncoding.DecodeString(ciphertext)
	if err != nil || len(raw) < minKeyringBytes {
		return ReasonKeyringUnreadable
	}
	return ""
}

// KeyringUpsertOp writes the account's keyring at (epoch, version), only where
// `applied` holds the write back from a refused guard. The epoch is the profile
// epoch whose root sealed it.
func KeyringUpsertOp(applied Cond, userID string, epoch, version int64, suite int, ciphertext string) DBOp {
	return Exec(`INSERT INTO profile_keyrings (user_id, epoch, version, suite, ciphertext)
  SELECT ?, ?, ?, ?, ? WHERE `+applied.SQL+`
  ON CONFLICT(user_id) DO UPDATE SET
    epoch = excluded.epoch, version = excluded.version,
    suite = excluded.suite, ciphertext = excluded.ciphertext`,
		append([]interface{}{userID, epoch, version, suite, ciphertext}, applied.Args...)...)
}

// JoinRequestAdminsSQL: a group's current OWNER and ADMIN accounts, ordered, at
// most 50 (a group with more answers the first ones by id, and the requester
// shows itself to those). Shared by `join-request.create` (its answer) and
// `join-request.admins` (the requester's re-read while pending).
const JoinRequestAdminsSQL = `SELECT a.user_id FROM conversation_participants a
	 WHERE a.conversation_id = ? AND a.left_at IS NULL AND a.role IN ('OWNER', 'ADMIN')
	   AND ` + AcceptedMemberAsASQL + `
	 ORDER BY a.user_id LIMIT 50`

// JoinRequestAdmins reads them. ok=false: the read failed and has been answered.
func JoinRequestAdmins(conversationID string) ([]string, bool) {
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if !DBQueryInto(JoinRequestAdminsSQL, []interface{}{conversationID}, &rows) {
		AckError("STORAGE_ERROR", "could not read the group's admins", true)
		return nil, false
	}
	ids := make([]string, 0, len(rows))
	for _, r := range rows {
		ids = append(ids, r.UserID)
	}
	return ids, true
}
