// device-revoke-self — handler for `device.revoke-self`.
//
// A phone that forgets an account takes itself off the account's roster. It
// used to do so with `device.revoke` through the outbox, which needs a session
// of the account — and a Forget ends that session and erases the database the
// outbox lives in, within seconds. Offline or on a slow network the removal
// never left the phone, the device stayed ACTIVE on the roster, and every
// Forget-and-import cycle brought the account one device nearer DEVICE_LIMIT.
//
// So the phone signs the removal while it still can (its device key and the
// account key), keeps the signed link in a ledger that outlives the wipe, and
// sends it HERE, now and at every later launch and reconnection, until this
// answers. By then there is no session and no device key left, so this function
// is PUBLIC: it asks for no caller at all. The link is the whole credential:
//
//   - it is the next link of the account's CURRENT head, by the chain rule every
//     roster writer applies (oh.ExtendChain — the account signature under the
//     pinned key, the co-signature under the credential the head lists);
//   - it removes ITS OWN CO-SIGNER and nothing else — besides it only the
//     companions the chain rule makes every link prune; it adds, renews, clears
//     nothing (oh.SelfRemovalOnly);
//   - that device is active now: listed, registered, not lapsed on the database
//     clock (oh.ActiveDeviceKey), and the link not signed in the future.
//
// A seed holder can sign `I_acct`; only the leaving device's own key co-signs,
// and all that key can do here is remove that device. A replayed link is either
// the head already (`already_landed`, its purges finished again) or behind it.
//
// It then commits exactly what `device.revoke` commits for a removal: the
// roster with `roster.changed` on the account topic (oh.CommitRoster), the
// revocation recorded and the device's prekeys, credential, push rows and key
// mailbox purged, its Space seats freed, the contacts told (oh.FinishRoster).
// The gateway session of the removed device is ended by the account's other
// devices, from its binding (device-sessions-owed), as for every removal.
//
// THE ANSWERS. Final refusals carry `details.reason`, and the phone drops the
// link on them: `link_stale` (the head moved; the owner removes the device from
// My devices on another phone), `not_self_removal`, `signature_invalid`,
// `device_not_active`, `no_roster`, `link_unreadable`, and the chain rule's own
// names for the rest. A storage failure is retryable and the phone keeps the
// link. Charged per account (oh.AckSelfRevokeBudgetSpent), so it cannot be
// hammered for one — and only once the link's account signature verified
// under the pinned key, so nobody but the account spends it.
package main

import (
	"crypto/ed25519"
	"encoding/base64"

	oh "anchat/serverless/oramahost"
)

type request struct {
	UserID        string `json:"user_id"`
	RosterVersion int64  `json:"roster_version"`
	RosterBlob    string `json:"roster_blob"`
	AccountSig    string `json:"account_sig"`
	Cosig         string `json:"cosig"`
}

// The refusals this function names. Final, every one: signing again cannot fix
// a link the phone no longer has the keys to sign.
const (
	reasonLinkStale       = "link_stale"
	reasonNotSelfRemoval  = "not_self_removal"
	reasonSignatureBad    = "signature_invalid"
	reasonDeviceNotActive = "device_not_active"
	reasonNoRoster        = "no_roster"
	reasonUnreadable      = "link_unreadable"
)

// The outcomes of an accepted request: three facts, three names, one result
// for the phone (the device is off the roster).
const (
	outcomeLanded         = "landed"
	outcomeAlreadyLanded  = "already_landed"
	outcomeAlreadyRemoved = "already_removed"
)

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckReason("VALIDATION_FAILED", reasonUnreadable, false, map[string]interface{}{"error": "invalid JSON payload"})
		return
	}
	if req.UserID == "" || req.RosterVersion <= 0 || req.RosterBlob == "" || req.AccountSig == "" || req.Cosig == "" {
		oh.AckReason("VALIDATION_FAILED", reasonUnreadable, false,
			map[string]interface{}{"error": "user_id and a signed roster (roster_version, roster_blob, account_sig, cosig) are required"})
		return
	}

	// Read before anything is looked up: an unreadable link costs no read.
	link, err := oh.ParseRosterBlob(req.RosterBlob, req.AccountSig, req.Cosig)
	if err != nil {
		if oh.AsSuiteError(err) != nil {
			oh.AckSuiteRefusal(err)
			return
		}
		oh.AckReason("VALIDATION_FAILED", reasonUnreadable, false, map[string]interface{}{"error": err.Error()})
		return
	}
	if link.UserID != req.UserID || link.RosterVersion != req.RosterVersion {
		oh.AckReason("VALIDATION_FAILED", reasonUnreadable, false,
			map[string]interface{}{"error": "user_id and roster_version must be the link's own"})
		return
	}
	// Recognised from the link alone, before any read: a link that does not
	// remove its own co-signer is not what this function takes, whatever head
	// it is judged against.
	if !oh.RevokesItsSigner(link) {
		oh.AckReason("AUTH_FORBIDDEN", reasonNotSelfRemoval, false, nil)
		return
	}
	userID := link.UserID
	self := link.Authorization.DeviceID

	// The account's signature, under the key the server pinned, before the
	// budget is charged or the chain read. The request
	// is public: judged in the order below, anyone who knows a user id spent
	// that account's self-removal budget with links nobody signed, and the
	// owner's real Forget was refused RATE_LIMITED. Only a seed holder can sign
	// I_acct, so only the account itself reaches the budget; a forged request
	// costs one indexed read and one verification. The chain rule checks the
	// same signature again below, against the same pinned key.
	pinned, stored, found, err := pinnedAccountKey(userID, link.RosterVersion, self)
	if err != nil {
		oh.AckChainLoadError("device.revoke-self: account key lookup failed", err)
		return
	}
	if !found {
		// No pinned key: no account holds a roster under this id.
		oh.AckReason("NOT_FOUND", reasonNoRoster, false, nil)
		return
	}
	if !oh.VerifyEd25519Strict(link.AccountSig, oh.AccountSignedBytes(link, link.Cosig), pinned) {
		oh.AckReason("AUTH_FORBIDDEN", reasonSignatureBad, false,
			map[string]interface{}{"rule": oh.RefuseBadAccountSignature})
		return
	}
	// A link the chain already holds, whose purges are done: every
	// stored link is served (door.keys, roster.chain), so a contact could
	// replay an account's old self-removal, signed by the account, and spend its
	// budget again. Answered from the same read, charging nothing and reading
	// no chain: the device it removes never comes back (no link re-adds a
	// revoked id), so the phone's debt is paid. A stored link whose purge is
	// unfinished goes the whole way below, where FinishRoster completes it.
	if stored.holds(req) && stored.Recorded {
		outcome := outcomeAlreadyRemoved
		if stored.HeadVersion == link.RosterVersion {
			outcome = outcomeAlreadyLanded
		}
		oh.AckOk(map[string]interface{}{"outcome": outcome, "device_id": self, "roster_version": link.RosterVersion})
		return
	}

	chain, err := oh.LoadStoredChain(userID)
	if err != nil {
		oh.AckChainLoadError("device.revoke-self: chain lookup failed", err)
		return
	}
	if chain.Head == nil {
		// No roster (a vanished account, or one that never published): there
		// is nothing to remove the device from.
		oh.AckReason("NOT_FOUND", reasonNoRoster, false, nil)
		return
	}
	if chain.AccountPublicKey == nil {
		oh.AckChainLoadError("device.revoke-self", &oh.CorruptChainError{Msg: "a roster is stored with no pinned account key"})
		return
	}
	// Charged only for an account that has a chain and only for a link its
	// account signed, so no request can leave a budget row for an id nobody
	// holds or spend another account's; before every write.
	if !oh.AckSelfRevokeBudgetSpent(userID) {
		return
	}
	// As every roster writer does: a purge an earlier writer lost is finished
	// first, whatever this link turns out to be (oh.HealRevocations).
	if err := oh.HealRevocations(userID, &chain); err != nil {
		oh.AckDBError("device.revoke-self: purge failed", err)
		return
	}

	step := oh.ExtendChain(chain.Head, link, chain.AccountPublicKey)
	switch step.Kind {
	case oh.StepUnchanged:
		// The very link the head is: an earlier send landed and its answer was
		// lost. Its purges are finished again (FinishRoster is idempotent).
		finish(userID, &chain, link, outcomeAlreadyLanded)
		return
	case oh.StepExtended:
		// Judged below.
	case oh.StepRolledBack, oh.StepEquivocation:
		answerBehindHead(&chain, link, self)
		return
	case oh.StepRefused:
		switch step.Reason {
		case oh.RefuseVersionGap, oh.RefusePrevHashMismatch:
			answerBehindHead(&chain, link, self)
		case oh.RefuseBadAccountSignature, oh.RefuseBadCosignature:
			oh.AckReason("AUTH_FORBIDDEN", reasonSignatureBad, false, map[string]interface{}{"rule": step.Reason})
		case oh.RefuseCosignerNotActive, oh.RefuseCosignerCredentialMismatch, oh.RefuseCosignerExpired:
			oh.AckReason("AUTH_FORBIDDEN", reasonDeviceNotActive, false, map[string]interface{}{"rule": step.Reason})
		default:
			// Any other rule: the link is not a removal the chain accepts.
			oh.AckReason("AUTH_FORBIDDEN", reasonNotSelfRemoval, false, map[string]interface{}{"rule": step.Reason})
		}
		return
	default:
		oh.AckError("SERVER_ERROR", "device.revoke-self: unknown chain step "+step.Kind, false)
		return
	}

	// Removes its co-signer and nothing else.
	if !oh.SelfRemovalOnly(chain.Head.Roster, link) {
		oh.AckReason("AUTH_FORBIDDEN", reasonNotSelfRemoval, false, nil)
		return
	}
	// The device is active now, by the database clock — not only at the
	// link's own `issued_at`, which the chain rule judged.
	_, _, _, standing, err := oh.ActiveDeviceKey(chain.Head, userID, self)
	if err != nil {
		oh.AckChainLoadError("device.revoke-self: credential lookup failed", err)
		return
	}
	if standing != "active" {
		oh.AckReason("AUTH_FORBIDDEN", reasonDeviceNotActive, false, map[string]interface{}{"standing": standing})
		return
	}
	// And not signed in the future (the one clock check of LinkAuthority a
	// valid co-signer can still fail). A revive renews; this renews nothing.
	reason, err := oh.LinkAuthority(chain.Head, link, oh.NowMillis(), oh.RecoveryPendingFor(userID))
	if err != nil {
		oh.AckDBError("device.revoke-self: authority check failed", err)
		return
	}
	if reason != "" {
		oh.AckLinkAuthority(reason)
		return
	}

	// Contacts, read before any write, so a failed read refuses the removal
	// instead of announcing it to nobody (as device.revoke).
	announce, ok := oh.RosterAnnouncementFor(userID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "contact lookup failed", true)
		return
	}
	// The removal commits to the profile the phone verified, its version held to the stored head. A Forget signed before a
	// publish that landed since is refused by name, final: the phone that signed it has erased
	// itself, and the account's other devices remove the device instead.
	removal, ok := oh.RemovalProfileGuard(chain.Head, link)
	if !ok {
		return
	}
	landed, _, err := oh.CommitRoster(oh.RosterCommit{UserID: userID, Link: link, Blob: req.RosterBlob,
		Removal: removal})
	if err != nil {
		oh.AckDBError("device.revoke-self: roster write failed", err)
		return
	}
	if !landed {
		// The removal named a profile version the head has left…
		if oh.AckIfRemovalProfileStale(userID, removal) {
			return
		}
		// …or another link took this version between the read and the write.
		oh.AckReason("CONFLICT", reasonLinkStale, false, nil)
		return
	}
	finishWith(userID, &chain, link, outcomeLanded, announce)
}

// answerBehindHead — the head is not the link's parent. If the device is gone
// from the chain already (this link landed and others followed, or another
// device removed it), the phone's debt is paid; otherwise the link is stale and
// the owner removes the device from another phone. "Gone" is said only for a
// link whose two signatures verify: the account's under the pinned key, the
// co-signer's under the credential the link itself carries.
func answerBehindHead(chain *oh.StoredChain, link oh.RosterLink, self string) {
	if !oh.VerifyEd25519Strict(link.Cosig, oh.CosignedBytes(link), link.Authorization.Credential.Ed25519Pub) ||
		!oh.VerifyEd25519Strict(link.AccountSig, oh.AccountSignedBytes(link, link.Cosig), chain.AccountPublicKey) {
		oh.AckReason("AUTH_FORBIDDEN", reasonSignatureBad, false, nil)
		return
	}
	if chain.Head.RevokedEver[self] {
		oh.AckOk(map[string]interface{}{
			"outcome":        outcomeAlreadyRemoved,
			"device_id":      self,
			"roster_version": chain.Head.Roster.RosterVersion,
		})
		return
	}
	oh.AckReason("CONFLICT", reasonLinkStale, false,
		map[string]interface{}{"head_version": chain.Head.Roster.RosterVersion})
}

// finish — FinishRoster for a link already stored, with the contacts read now.
func finish(userID string, chain *oh.StoredChain, link oh.RosterLink, outcome string) {
	announce, ok := oh.RosterAnnouncementFor(userID)
	if !ok {
		oh.AckError("STORAGE_ERROR", "contact lookup failed", true)
		return
	}
	finishWith(userID, chain, link, outcome, announce)
}

func finishWith(userID string, chain *oh.StoredChain, link oh.RosterLink, outcome string, announce oh.RosterAnnouncement) {
	report, err := oh.FinishRoster(userID, chain, link, announce)
	if err != nil {
		oh.AckDBError("device.revoke-self: purge failed", err)
		return
	}
	oh.AckOk(report.AckFields(map[string]interface{}{
		"outcome":        outcome,
		"device_id":      link.Authorization.DeviceID,
		"roster_version": link.RosterVersion,
	}))
}

// The first read, one batch on the account's own rows: the pinned key, the
// stored link at the request's version, the head's version, and whether the
// leaving device's revocation is recorded. Each a primary-key or indexed read.
const (
	pinnedAccountKeySQL = `SELECT account_public_key FROM account_identities WHERE user_id = ?`
	storedLinkAtSQL     = `SELECT roster_blob, account_sig, cosig FROM device_rosters WHERE user_id = ? AND roster_version = ?`
	headVersionSQL      = `SELECT COALESCE(MAX(roster_version), 0) AS head_version FROM device_rosters WHERE user_id = ?`
	revokedRecordedSQL  = `SELECT 1 AS recorded FROM revoked_devices WHERE user_id = ? AND device_id = ?`
)

// storedAt is what the first read says of the request's version.
type storedAt struct {
	Link        *storedLink
	HeadVersion int64
	Recorded    bool
}

type storedLink struct {
	RosterBlob string  `json:"roster_blob"`
	AccountSig string  `json:"account_sig"`
	Cosig      *string `json:"cosig"`
}

// holds: the stored link at the version is the request's, byte for byte.
func (s storedAt) holds(req request) bool {
	return s.Link != nil && s.Link.Cosig != nil && s.Link.RosterBlob == req.RosterBlob &&
		s.Link.AccountSig == req.AccountSig && *s.Link.Cosig == req.Cosig
}

// pinnedAccountKey reads the pinned key and what the chain holds at `version`.
// found is false when the account has no pinned key; a stored key that is not
// 32 bytes of base64 is a corrupt chain, never a refusal of the request.
func pinnedAccountKey(userID string, version int64, deviceID string) ([]byte, storedAt, bool, error) {
	var keys []struct {
		AccountPublicKey string `json:"account_public_key"`
	}
	var links []storedLink
	var heads []struct {
		HeadVersion int64 `json:"head_version"`
	}
	var recorded []struct {
		Recorded int `json:"recorded"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		oh.Query(pinnedAccountKeySQL, userID),
		oh.Query(storedLinkAtSQL, userID, version),
		oh.Query(headVersionSQL, userID),
		oh.Query(revokedRecordedSQL, userID, deviceID),
	}, []interface{}{&keys, &links, &heads, &recorded}); err != nil {
		return nil, storedAt{}, false, err
	}
	var at storedAt
	if len(links) > 0 {
		at.Link = &links[0]
	}
	if len(heads) > 0 {
		at.HeadVersion = heads[0].HeadVersion
	}
	at.Recorded = len(recorded) > 0
	if len(keys) == 0 {
		return nil, at, false, nil
	}
	key, err := base64.StdEncoding.DecodeString(keys[0].AccountPublicKey)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return nil, at, false, &oh.CorruptChainError{Msg: "pinned account key is not a 32-byte base64 key"}
	}
	return key, at, true, nil
}
