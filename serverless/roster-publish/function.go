// roster-publish — handler for `roster.publish`.
//
// Stores one link of an account's signed device roster chain. The roster is
// THE membership authority: a device is current iff it is active in the
// highest link of a chain whose every link is authorized.
//
// TWO KINDS OF LINK ARRIVE HERE, AND ONE DOES NOT:
//
//   - genesis — version 1 of a new account, co-signed by its sole first device.
//     Accepted only when the account's recovery vault is CONFIRMED and names
//     the same `R_pub` (vault first: no account exists whose roster
//     commits to an R that no vault holds) — or, for an account created
//     without recovery words, commits to no recovery key and no
//     confirmed vault exists. The genesis device's credential
//     rides in the request and is registered in the same commit: nothing
//     else registers a first device.
//   - device — any later link co-signed by a device active in the head: an
//     expiry refresh, "clear revoked entry", a revocation, and a credential RENEWAL — the co-signer's own credential, the
//     same keys under a new window, registered in the link's own commit — a
//     PRIMARY TRANSFER, the pruning of lapsed companions and the primary role
//     moving off a lapsed primary. Revocations normally come through
//     `device.revoke`, which also purges the device; one that comes through
//     here (a pruned companion included) is purged the same way
//     (oh.PurgeRevokedDevices).
//   - recovery — REFUSED. A recovery link is held for 24 hours by
//     `recovery.start` and stored by `recovery.complete`; storing it here would
//     skip the window every live device gets to cancel it in.
//
// THE CHAIN RULE RUNS HERE TOO, and it is defense in depth, never the
// authority. Every client verifies every link itself against keys it pinned;
// the server refuses to store a link its own clients would refuse, because
// such a link at `head + 1` would block every honest link after it. A hostile
// server is outside what this protects.
//
// `roster_blob` is still never parsed into COLUMNS: it is read to judge the
// link, and stored whole. The moment membership becomes queryable
// server-side it becomes a social graph, which the server must never hold.
//
// A GENESIS BINDS ITS SESSION (migration 0163). The first
// device has no join request and no recovery to carry the proof that its
// gateway session is its own, and it may be removed before it ever calls
// device.bind (a phone that dies right after its genesis, then a recovery):
// its session — the account's FIRST device at the gateway, so an ACTIVE one —
// would then be on file nowhere, and no device of the account could end it.
// So the genesis carries the binding proof both keys make over (user, device,
// did) for the session it is published through (`get_caller_device_id`, the
// gateway's word), and its commit writes the binding.
//
// THE ANCHOR RIDES ALONG. `account_public_key` is written once, with
// genesis. A different key later is refused — an UPDATE would silently
// invalidate every safety number the account's peers have ever verified, and
// would be exactly the shape of the substitution attack the safety-number check
// detects.
package main

import (
	oh "anchat/serverless/oramahost"
)

type request struct {
	RosterVersion int64  `json:"roster_version"`
	RosterBlob    string `json:"roster_blob"`
	AccountSig    string `json:"account_sig"`
	Cosig         string `json:"cosig"`
	// I_acct's public half, base64. Required: a roster nobody can verify is
	// not a roster, it is a blob.
	AccountPublicKey string `json:"account_public_key"`
	// The credential a link registers, in its wire form (base64
	// encodeCredential, with I_acct's signature): the first device's, for a
	// genesis; the co-signer's renewed one, for a renewal.
	Credential string `json:"credential"`
	// The delivery key the credential commits to, standard base64: sent
	// with a genesis and with a renewal, checked against the credential's
	// delivery_keys_hash, and stored beside it.
	DeliveryX25519Pub string `json:"delivery_x25519_pub"`
	DeliveryMlkemPub  string `json:"delivery_mlkem_pub"`
	// Genesis only, optional: what the first device calls itself, for its
	// owner's device list. Never signed (see device-rename).
	DeviceName string `json:"device_name"`
	// Genesis only: the binding of the session it is published through to the
	// first device (oh.VerifySessionBindingProof), I_dev's and the session key's.
	BindingSig    string `json:"binding_sig"`
	SessionKeySig string `json:"session_key_sig"`
	SessionKeyJwk string `json:"session_key_jwk"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON payload", false)
		return
	}
	if req.RosterVersion <= 0 || req.RosterBlob == "" || req.AccountSig == "" || req.Cosig == "" {
		oh.AckError("VALIDATION_FAILED", "roster_version, roster_blob, account_sig and cosig are required", false)
		return
	}
	accountKey, ok := oh.DecodeB64(req.AccountPublicKey, 32)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "account_public_key must be a 32-byte base64 key", false)
		return
	}

	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}

	link, ok := oh.ParseLinkRequest(caller, req.RosterVersion, req.RosterBlob, req.AccountSig, req.Cosig)
	if !ok {
		return
	}
	if link.Authorization.Kind == oh.AuthRecovery {
		oh.AckReason("VALIDATION_FAILED", "recovery_via_recovery_start", false, nil)
		return
	}

	chain, err := oh.LoadStoredChain(caller)
	if err != nil {
		oh.AckChainLoadError("roster.publish: chain lookup failed", err)
		return
	}
	// Every revocation the stored chain made is recorded and purged BEFORE
	// anything else happens here, whatever this link turns out to be (see
	// oh.HealRevocations: a purge an earlier writer lost is finished by the
	// next roster write of any kind).
	if err := oh.HealRevocations(caller, &chain); err != nil {
		oh.AckDBError("roster.publish: revocation purge failed", err)
		return
	}
	if chain.AccountPublicKey != nil && !oh.BytesEqual(chain.AccountPublicKey, accountKey) {
		// Not recoverable by retrying, and deliberately not an UPDATE:
		// account-key succession would be the flow that changes the anchor on
		// purpose, and there is no such flow.
		oh.AckReason("CONFLICT", "account_key_mismatch", false, nil)
		return
	}

	// Who needs telling that the device set moved. Read before any write, so a
	// failed read refuses the publish instead of announcing it to nobody.
	announce, ok := oh.RosterAnnouncementFor(caller)
	if !ok {
		oh.AckError("STORAGE_ERROR", "contact lookup failed", true)
		return
	}

	if chain.Head == nil {
		publishGenesis(caller, req, link, accountKey, &chain, announce)
		return
	}
	publishNext(caller, req, link, &chain, announce)
}

// publishGenesis stores version 1, pins the account key and registers the
// genesis device — in one commit, because none of the three means anything
// without the other two.
func publishGenesis(caller string, req request, link oh.RosterLink, accountKey []byte, chain *oh.StoredChain, announce oh.RosterAnnouncement) {
	if link.Authorization.Kind != oh.AuthGenesis {
		// A device-authorized link with nothing to extend: the account has not
		// finished its first device.
		oh.AckReason("NOT_FOUND", "no_roster", false, nil)
		return
	}
	if req.Credential == "" {
		oh.AckError("VALIDATION_FAILED", "credential is required for a genesis", false)
		return
	}
	credBytes, ok := oh.DecodeB64(req.Credential, -1)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "credential must be base64", false)
		return
	}
	cred, err := oh.DecodeCredential(credBytes)
	if err != nil {
		oh.AckUnreadable(err)
		return
	}
	if cred.UserID != caller || cred.DeviceID != link.Authorization.DeviceID {
		oh.AckError("VALIDATION_FAILED", "credential is not the genesis device's", false)
		return
	}
	if !oh.VerifyCredentialSignature(cred, accountKey) {
		oh.AckReason("AUTH_FORBIDDEN", "credential_signature_invalid", false, nil)
		return
	}
	// The registered credential must be the one the genesis lists: the same
	// canonical credential, so the same hash. (AcceptGenesis below ties the
	// embedded credential to the listed hash; this ties the registered one.)
	if !oh.BytesEqual(oh.CredentialHash(cred.DeviceCredential), oh.CredentialHash(link.Authorization.Credential)) {
		oh.AckReason("AUTH_FORBIDDEN", "credential_mismatch", false, nil)
		return
	}
	// The delivery key the credential commits to, served beside it from now on.
	deliveryKeys, reason := oh.ReadDeliveryKeys(req.DeliveryX25519Pub, req.DeliveryMlkemPub, cred.DeviceCredential)
	if reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}
	if oh.AckIfDeviceIDHeldElsewhere("roster.publish", caller, cred.DeviceID) {
		return
	}
	// The session the genesis is published through, and the proof that it is
	// the first device's (see the top of this file).
	session, ok := oh.CallerGatewaySession()
	if !ok {
		return
	}
	proof, reason := oh.VerifySessionBindingProof(caller, cred.DeviceID, session.DeviceID, cred.Ed25519Pub,
		req.BindingSig, req.SessionKeySig, req.SessionKeyJwk)
	if reason != "" {
		oh.AckReason("AUTH_FORBIDDEN", reason, false, nil)
		return
	}

	// VAULT FIRST. Three different facts, three answers.
	var vaults []struct {
		RecoveryPub string  `json:"recovery_pub"`
		ConfirmedAt *string `json:"confirmed_at"`
	}
	if err := oh.DBQueryV2(
		`SELECT recovery_pub, confirmed_at FROM recovery_vaults WHERE user_id = ?`,
		[]interface{}{caller}, &vaults,
	); err != nil {
		oh.AckDBError("roster.publish: recovery vault lookup failed", err)
		return
	}
	// NO RECOVERY WORDS: the owner chose none, and genesis
	// commits to no recovery key. Accepted only where no CONFIRMED vault
	// exists — a confirmed one is another seed holder's words, and a genesis
	// may not slip past them. An unconfirmed vault (words drawn, then skipped)
	// is dropped in the same commit: nothing can ever use it.
	noWords := !oh.HasRecoveryKey(link.RecoveryPub)
	if noWords {
		if len(vaults) > 0 && vaults[0].ConfirmedAt != nil {
			oh.AckReason("CONFLICT", "recovery_key_mismatch", false, nil)
			return
		}
	} else {
		if len(vaults) == 0 {
			oh.AckReason("CONFLICT", "recovery_vault_missing", false, nil)
			return
		}
		if vaults[0].ConfirmedAt == nil {
			oh.AckReason("CONFLICT", "recovery_vault_unconfirmed", false, nil)
			return
		}
		vaultPub, ok := oh.DecodeB64(vaults[0].RecoveryPub, 32)
		if !ok || !oh.BytesEqual(vaultPub, link.RecoveryPub) {
			oh.AckReason("CONFLICT", "recovery_key_mismatch", false, nil)
			return
		}
	}

	if step := oh.AcceptGenesis(link, caller, accountKey, nil); step.Kind != oh.StepExtended {
		oh.AckChainStep(step)
		return
	}
	// Signed now, by a credential valid now: on the database clock.
	if !oh.LinkAuthorityHolds("roster.publish", caller, nil, link) {
		return
	}

	ours, oursArgs := oh.RosterRowIsOurs(caller, link)
	var extra []oh.DBOp
	var guard rowGuard
	if noWords {
		// Only if this genesis is the one stored.
		extra = append(extra, oh.Exec(
			`DELETE FROM recovery_vaults WHERE user_id = ? AND confirmed_at IS NULL AND `+ours,
			append([]interface{}{caller}, oursArgs...)...,
		))
		// The vault read above is a read: another seed holder's words may be
		// confirmed between it and this commit. The genesis is written only
		// while none is — and, refused on that, says so rather than passing
		// for a version another link took.
		guard = rowGuard{
			sql:  `NOT EXISTS (SELECT 1 FROM recovery_vaults WHERE user_id = ? AND confirmed_at IS NOT NULL)`,
			args: []interface{}{caller},
			lost: func() {
				var confirmed []struct {
					N int64 `json:"n"`
				}
				if err := oh.DBQueryV2(
					`SELECT COUNT(*) AS n FROM recovery_vaults WHERE user_id = ? AND confirmed_at IS NOT NULL`,
					[]interface{}{caller}, &confirmed,
				); err != nil {
					oh.AckDBError("roster.publish: recovery vault lookup failed", err)
					return
				}
				if len(confirmed) == 0 {
					oh.AckError("STORAGE_ERROR", "recovery vault count returned no row", true)
					return
				}
				if confirmed[0].N > 0 {
					oh.AckReason("CONFLICT", "recovery_key_mismatch", false, nil)
					return
				}
				oh.AckReason("CONFLICT", "roster_version_taken", false, nil)
			},
		}
	}
	commit(caller, req, link, chain, announce, guard, append([]oh.DBOp{
		// Pinned only if this genesis is the one stored: a losing genesis
		// must not pin its key beside the winner's roster.
		oh.Exec(
			`INSERT OR IGNORE INTO account_identities
			   (user_id, account_public_key, succession_version, created_at, updated_at)
			 SELECT ?, ?, 1, ?, ? WHERE `+ours,
			append([]interface{}{caller, req.AccountPublicKey, link.IssuedAt, link.IssuedAt}, oursArgs...)...,
		),
		oh.CredentialRowOp(caller, cred, deliveryKeys, req.DeviceName, link),
	}, append(oh.AdmissionBindingOps(caller, cred.DeviceID, session.DeviceID, proof, ours, oursArgs), extra...)...))
}

// publishNext stores a device-authorized link that extends the stored head.
func publishNext(caller string, req request, link oh.RosterLink, chain *oh.StoredChain, announce oh.RosterAnnouncement) {
	if chain.AccountPublicKey == nil {
		oh.AckChainLoadError("roster.publish", &oh.CorruptChainError{Msg: "a roster is stored with no pinned account key"})
		return
	}
	step := oh.ExtendChain(chain.Head, link, chain.AccountPublicKey)
	switch step.Kind {
	case oh.StepUnchanged:
		// OUR OWN EARLIER ATTEMPT: the same link, already at the head. The
		// outbox retries under the same bytes because the first attempt's
		// answer never arrived, so whatever came after its commit — the
		// purges, the contacts' announcement — may not have happened. Both
		// are repeated: the purges are idempotent (and the heal above already
		// ran them), and a second `roster.changed` only sends a contact to
		// fetch a chain it may already hold.
		report, err := oh.FinishRoster(caller, chain, link, announce)
		if err != nil {
			oh.AckDBError("roster.publish: revocation purge failed", err)
			return
		}
		oh.AckOk(report.AckFields(map[string]interface{}{"roster_version": link.RosterVersion, "deduped": true}))
		return
	case oh.StepExtended:
	default:
		oh.AckChainStep(step)
		return
	}
	if !oh.LinkAuthorityHolds("roster.publish", caller, chain.Head, link) {
		return
	}
	// NO DEVICE JOINS HERE. An expiry refresh, a
	// revocation, "clear revoked entry", a renewal, a transfer: each keeps or
	// removes devices, and a renewal relists only its own co-signer, under the
	// same keys. A device is added only by device.approve, after the owner's
	// code check, or by recovery.complete, after the 24 hours every device gets
	// to cancel it — a link that adds one here would skip both.
	if !oh.KeepsHeadDevicesOrRenews(chain.Head.Roster, link) {
		oh.AckReason("AUTH_FORBIDDEN", oh.ReasonAdditionsOnlyByApproval, false, nil)
		return
	}
	if link.RenewedCredential == nil {
		commit(caller, req, link, chain, announce, rowGuard{}, nil)
		return
	}

	// A RENEWAL. The link lists the renewed credential; the server
	// must then SERVE it, or every contact fetches a bundle that matches
	// nothing the roster says. So the signed credential rides in the request,
	// must be exactly the one the link carries, and replaces the device's row
	// in the link's own commit.
	cred, ok := renewedCredential(req, link, chain.AccountPublicKey)
	if !ok {
		return
	}
	// The renewal's new delivery key (rule 4 as amended), replacing the
	// old one in the row in the same statement.
	deliveryKeys, reason := oh.ReadDeliveryKeys(req.DeliveryX25519Pub, req.DeliveryMlkemPub, cred.DeviceCredential)
	if reason != "" {
		oh.AckReason("VALIDATION_FAILED", reason, false, nil)
		return
	}
	holds, holdsArgs := oh.CredentialRowHoldsKeys(caller, cred.DeviceCredential)
	commit(caller, req, link, chain, announce, rowGuard{
		sql:  holds,
		args: holdsArgs,
		lost: func() {
			// Two different facts: no credential with these keys to renew (the
			// device was removed meanwhile, or never registered), or a version
			// another link took.
			var rows []struct {
				N int64 `json:"n"`
			}
			if err := oh.DBQueryV2(`SELECT COUNT(*) AS n FROM device_credentials WHERE `+holds, holdsArgs, &rows); err != nil {
				oh.AckDBError("roster.publish: credential lookup failed", err)
				return
			}
			if len(rows) == 0 {
				oh.AckError("STORAGE_ERROR", "credential count returned no row", true)
				return
			}
			if rows[0].N == 0 {
				oh.AckReason("AUTH_FORBIDDEN", "renewal_credential_not_registered", false, nil)
				return
			}
			oh.AckReason("CONFLICT", "roster_version_taken", false, nil)
		},
	}, []oh.DBOp{oh.CredentialRowUpdate(caller, cred, deliveryKeys, link)})
}

// renewedCredential reads the signed credential a renewal registers and holds
// it to the link: signed by the account, and exactly the credential the link
// carries (the same canonical bytes, so the same hash). On failure it has
// acked and returns ok=false.
func renewedCredential(req request, link oh.RosterLink, accountKey []byte) (oh.SignedDeviceCredential, bool) {
	var none oh.SignedDeviceCredential
	if req.Credential == "" {
		oh.AckError("VALIDATION_FAILED", "credential is required for a renewal", false)
		return none, false
	}
	raw, ok := oh.DecodeB64(req.Credential, -1)
	if !ok {
		oh.AckError("VALIDATION_FAILED", "credential must be base64", false)
		return none, false
	}
	cred, err := oh.DecodeCredential(raw)
	if err != nil {
		oh.AckUnreadable(err)
		return none, false
	}
	if !oh.VerifyCredentialSignature(cred, accountKey) {
		oh.AckReason("AUTH_FORBIDDEN", "credential_signature_invalid", false, nil)
		return none, false
	}
	if !oh.BytesEqual(oh.CredentialHash(cred.DeviceCredential), oh.CredentialHash(*link.RenewedCredential)) {
		oh.AckReason("AUTH_FORBIDDEN", "renewal_credential_mismatch", false, nil)
		return none, false
	}
	return cred, true
}

// rowGuard — a condition the roster row is written under, and the answer when
// the link did not land: a guard that failed and a version another link took
// are different facts, and `lost` tells them apart. The zero value is no
// guard. Passed as a value: the server SQL lint reads no SQL through a pointer.
type rowGuard struct {
	sql  string
	args []interface{}
	lost func()
}

// commit stores the link with `with` (statements that must land with it) and
// the account-topic `roster.changed`, all in one commit and the event only if
// the link landed; then purges what it revokes and tells the contacts.
func commit(caller string, req request, link oh.RosterLink, chain *oh.StoredChain, announce oh.RosterAnnouncement, guard rowGuard, with []oh.DBOp) {
	c := oh.RosterCommit{
		UserID: caller, Link: link, Blob: req.RosterBlob, With: with,
	}
	if guard.sql != "" {
		c.Guard, c.GuardArgs = guard.sql, guard.args
	}
	// Each removal (a lapsed companion pruned, a revocation) commits to the profile this device
	// verified; its version is held to the stored head in the commit.
	removal, ok := oh.RemovalProfileGuard(chain.Head, link)
	if !ok {
		return
	}
	c.Removal = removal
	landed, _, err := oh.CommitRoster(c)
	if err != nil {
		oh.AckDBError("roster.publish", err)
		return
	}
	if !landed && oh.AckIfRemovalProfileStale(caller, removal) {
		return
	}
	if !landed && guard.sql != "" {
		guard.lost()
		return
	}
	if !landed {
		// Another link took this version between our read and our write.
		// Rosters are immutable once published: a lost race, and the writer
		// rebuilds on the new head. Nothing of ours was written: every other
		// statement in the commit was conditional on this link landing.
		oh.AckReason("CONFLICT", "roster_version_taken", false, nil)
		return
	}
	// A device this link removes stops at once, everywhere, as it does through
	// device.revoke (roster first, then the purges: see oh.PurgeRevokedDevices);
	// then the contacts hear, in commits of their own.
	report, err := oh.FinishRoster(caller, chain, link, announce)
	if err != nil {
		oh.AckDBError("roster.publish: revocation purge failed", err)
		return
	}
	// How many CONTACTS this reached and how many it did not, excluding this
	// account's own topic (which heard in the roster's own commit): without
	// this, a device change that reached nobody looks delivered from the
	// publisher's side.
	oh.AckOk(report.AckFields(map[string]interface{}{"roster_version": link.RosterVersion}))
}
