package oramahost

// What the server adds to the chain rule:
// the same authority, judged again on the DATABASE clock.
//
// The chain rule reads no clock: every authority question about a link — was
// the co-signer valid, which devices had lapsed — is answered at the link's own
// signed `issued_at`, so two verifiers never disagree. That leaves one thing
// only a party with a trustworthy clock can check: that `issued_at` is not a
// lie. An honest server can, so it does:
//
//   - a link is refused when its `issued_at` is more than five minutes past
//     the database clock (`issued_in_future`). An OLDER one is accepted: an
//     outbox delivers late, and a device offline for a while still means what
//     it signed;
//   - the co-signer must be valid NOW as well as at `issued_at`
//     (`cosigner_expired`) — otherwise a lapsed device could backdate a link
//     to a moment it still was — unless the link is a lapsed primary's revive,
//     and then only while no recovery of the account is pending
//     (`revive_blocked_by_recovery`): a phone that sat unused for months must
//     not be able to come back and cancel its owner's recovery.
//
// Defense in depth, as the rest of the server's chain rule. A hostile
// server is outside what this protects; the stated residual is a link
// backdated into the gap after the head's `issued_at`.

import (
	"encoding/base64"
	"fmt"
)

// Refusal reasons (details.reason), stable for the client.
const (
	ReasonIssuedInFuture         = "issued_in_future"
	ReasonCosignerExpired        = "cosigner_expired"
	ReasonReviveBlockedByRecover = "revive_blocked_by_recovery"
)

// LinkAuthority — the server's clock checks on a link the chain rule has just
// extended `head` with. "" when it may be stored. `recoveryPending` is asked
// only when the answer depends on it (a revive), so a writer that is not
// reviving makes no extra read.
func LinkAuthority(head *ChainHead, next RosterLink, nowMs int64, recoveryPending func() (bool, error)) (string, error) {
	issued, err := ParseStrictTime(next.IssuedAt)
	if err != nil {
		// The parser refused this already; a link reaching here unparsed is a
		// caller that skipped it.
		return "", fmt.Errorf("LinkAuthority: issued_at %q is not a strict time", next.IssuedAt)
	}
	if issued > nowMs+IssuedAtFutureSkewMs {
		return ReasonIssuedInFuture, nil
	}
	if next.Authorization.Kind == AuthRecovery {
		return "", nil
	}
	until, err := ParseStrictTime(next.Authorization.Credential.ExpiresAt)
	if err != nil {
		return "", fmt.Errorf("LinkAuthority: the co-signer's expires_at is not a strict time")
	}
	if until > nowMs {
		return "", nil
	}
	// Lapsed now. Only a primary reviving alone may sign.
	if !isRevive(head, next, nowMs) {
		return ReasonCosignerExpired, nil
	}
	pending, err := recoveryPending()
	if err != nil {
		return "", err
	}
	if pending {
		return ReasonReviveBlockedByRecover, nil
	}
	return "", nil
}

// isRevive — `next` renews the head's primary, which co-signs it, while every
// other device of the head has lapsed by `nowMs`. The chain rule has already
// held the link's shape to a revive at its own `issued_at`.
func isRevive(head *ChainHead, next RosterLink, nowMs int64) bool {
	if head == nil || next.Authorization.Kind != AuthDevice || next.RenewedCredential == nil {
		return false
	}
	if head.Roster.PrimaryDeviceID != next.Authorization.DeviceID {
		return false
	}
	for _, d := range head.Roster.Devices {
		if d.DeviceID == next.Authorization.DeviceID {
			continue
		}
		until, err := ParseStrictTime(d.CredExpiresAt)
		if err != nil || until > nowMs {
			return false
		}
	}
	return true
}

// RecoveryPendingFor — is a recovery of the account open: started, neither
// cancelled nor completed, and not made stale by a roster that moved since?
func RecoveryPendingFor(userID string) func() (bool, error) {
	return func() (bool, error) {
		p, err := LoadPendingRecovery(userID)
		if err != nil {
			return false, err
		}
		return p != nil && p.Open(), nil
	}
}

// AckLinkAuthority answers a refusal from LinkAuthority. Both are final for
// the link as signed: a rebuild signs a new one, with a new `issued_at`.
func AckLinkAuthority(reason string) {
	AckReason("AUTH_FORBIDDEN", reason, false, nil)
}

// LinkAuthorityHolds runs LinkAuthority for a roster writer and answers a
// refusal or a failed read itself. True to go on. One call shape for every
// writer, so none of them can skip the clock.
func LinkAuthorityHolds(context, userID string, head *ChainHead, link RosterLink) bool {
	reason, err := LinkAuthority(head, link, NowMillis(), RecoveryPendingFor(userID))
	if err != nil {
		AckDBError(context+": authority check failed", err)
		return false
	}
	if reason != "" {
		AckLinkAuthority(reason)
		return false
	}
	return true
}

// KeepsHeadDevicesOrRenews — every device `next` lists is one the head lists,
// under the same entry, except the co-signer renewing its own window, whose
// entry must be exactly the renewed credential's. What
// `KeepsOnlyHeadDevices` asks, for a link that may carry a renewal: still no
// device joins outside device.approve and recovery.complete.
func KeepsHeadDevicesOrRenews(head, next RosterLink) bool {
	renewing := ""
	if next.RenewedCredential != nil && next.Authorization.Kind == AuthDevice {
		renewing = next.Authorization.DeviceID
	}
	for _, d := range next.Devices {
		prev, ok := head.Entry(d.DeviceID)
		if !ok {
			return false
		}
		if d.DeviceID == renewing {
			if !EntryDescribes(d, *next.RenewedCredential) {
				return false
			}
			continue
		}
		if !sameEntry(prev, d) {
			return false
		}
	}
	return true
}

// DevicesPlusPruned — `next` lists exactly the head's devices, minus devices
// it revokes because they had lapsed by its `issued_at`, plus exactly `added`
// under the entry `addedCred` makes; it renews nothing and clears nothing.
// What an approval may be, now that every link prunes lapsed
// companions — and, when the primary was among them, names a new one, which
// the chain rule has already judged.
func DevicesPlusPruned(head, next RosterLink, added string, addedCred DeviceCredential) bool {
	if head.HasDevice(added) || next.RenewedCredential != nil {
		return false
	}
	issued, err := ParseStrictTime(next.IssuedAt)
	if err != nil {
		return false
	}
	e, ok := next.Entry(added)
	if !ok || !EntryDescribes(e, addedCred) {
		return false
	}
	newly := newlyRevokedIDs(head, next)
	for id := range newly {
		was, listed := head.Entry(id)
		if !listed {
			return false
		}
		until, err := ParseStrictTime(was.CredExpiresAt)
		if err != nil || until > issued {
			return false
		}
	}
	for _, d := range head.Devices {
		if newly[d.DeviceID] {
			continue
		}
		now, ok := next.Entry(d.DeviceID)
		if !ok || !sameEntry(d, now) {
			return false
		}
	}
	if len(next.Devices) != len(head.Devices)-len(newly)+1 {
		return false
	}
	return keepsRevokedRecord(head, next)
}

// RevokesItsSigner — `l` is co-signed by a device and revokes that device: it is
// no longer listed and the revoked set names it. Read from the link alone, so a
// self-removal is recognised whether or not it extends the head it is judged
// against (device-revoke-self: a link that already landed, or one the chain
// has moved past).
func RevokesItsSigner(l RosterLink) bool {
	if l.Authorization.Kind != AuthDevice || l.HasDevice(l.Authorization.DeviceID) {
		return false
	}
	for _, r := range l.Revoked {
		if r.DeviceID == l.Authorization.DeviceID {
			return true
		}
	}
	return false
}

// SelfRemovalOnly — `next` is its co-signer removing ITSELF and nothing else
// (`device.revoke-self`): it revokes the co-signer, and besides it
// only the companions that had lapsed by its `issued_at`, which the chain rule
// makes every link prune (`lapsed-device-listed`); every other device
// of the head is listed under the entry it had; it renews nothing, adds nothing
// and clears nothing from the revoked record. The primary, when it was the one
// leaving, has moved as the chain rule requires, which has already been judged.
//
// Why so narrow: the request is public and carries no session, so the link is
// the whole of what is believed. A seed holder can sign `I_acct`, but only the
// leaving device's own key co-signs this, and with it all it can do is remove
// that device.
func SelfRemovalOnly(head, next RosterLink) bool {
	if !RevokesItsSigner(next) || next.RenewedCredential != nil || !head.HasDevice(next.Authorization.DeviceID) {
		return false
	}
	issued, err := ParseStrictTime(next.IssuedAt)
	if err != nil {
		return false
	}
	newly := newlyRevokedIDs(head, next)
	for id := range newly {
		if id == next.Authorization.DeviceID {
			continue
		}
		was, listed := head.Entry(id)
		if !listed {
			return false
		}
		until, err := ParseStrictTime(was.CredExpiresAt)
		if err != nil || until > issued {
			return false
		}
	}
	for _, d := range head.Devices {
		if newly[d.DeviceID] {
			continue
		}
		now, ok := next.Entry(d.DeviceID)
		if !ok || !sameEntry(d, now) {
			return false
		}
	}
	if len(next.Devices) != len(head.Devices)-len(newly) {
		return false
	}
	return keepsRevokedRecord(head, next)
}

// CredentialRowUpdate — the renewed credential replaces the device's row in the
// link's own commit: the same three keys (the WHERE holds them to
// it), a new window and signature. `registered_at_ms` — where the device's
// view of history begins, and its join date — is left as it was. Written only
// if this link is the one that landed (RosterRowIsOurs).
//
// The renewal rotates the delivery key (rule 4 as amended), so the new
// keys the renewed credential commits to replace the old ones in the same
// statement: a row never pairs a credential with keys it does not commit to.
func CredentialRowUpdate(userID string, c SignedDeviceCredential, keys DeliveryKeys, l RosterLink) DBOp {
	b64 := base64.StdEncoding.EncodeToString
	guard, guardArgs := RosterRowIsOurs(userID, l)
	args := []interface{}{
		b64(c.AccountSig), c.CreatedAt, c.ExpiresAt, b64(keys.X25519Pub), b64(keys.MlkemPub),
		userID, c.DeviceID, b64(c.Ed25519Pub), b64(c.X25519Pub), b64(c.MlkemPub), c.Suite,
	}
	return Exec(
		`UPDATE device_credentials SET account_sig = ?, created_at = ?, expires_at = ?,
		        delivery_x25519_pub = ?, delivery_mlkem_pub = ?
		  WHERE user_id = ? AND device_id = ? AND ed25519_pub = ? AND x25519_pub = ? AND mlkem_pub = ?
		    AND suite = ?
		    AND `+guard,
		append(args, guardArgs...)...,
	)
}

// CredentialRowHoldsKeys — the SQL condition "this device has a registered
// credential with exactly these keys (under the same suite)", the guard a renewal's roster row is
// written under: a link listing a renewed credential the server cannot then
// serve would leave every contact with a bundle that matches nothing.
func CredentialRowHoldsKeys(userID string, c DeviceCredential) (string, []interface{}) {
	b64 := base64.StdEncoding.EncodeToString
	return `EXISTS (SELECT 1 FROM device_credentials
	                 WHERE user_id = ? AND device_id = ? AND ed25519_pub = ? AND x25519_pub = ? AND mlkem_pub = ?
	                   AND suite = ?)`,
		[]interface{}{userID, c.DeviceID, b64(c.Ed25519Pub), b64(c.X25519Pub), b64(c.MlkemPub), c.Suite}
}
