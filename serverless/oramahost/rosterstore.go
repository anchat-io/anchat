package oramahost

// What the roster functions share: the stored chain as
// the chain rule reads it, the answer to a link it refuses, the purges that
// make a revocation bite, the account-topic events and the security alert.
//
// Every roster writer — roster-publish, device-revoke, device-revoke-self,
// device-approve, recovery-complete — asks these the same way, so the next writer cannot
// forget a step the others take (the rule: "a rule that lives in one
// writer is a rule the next writer will break").

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// =============================================================================
// The stored chain
// =============================================================================

// StoredChain — an account's chain as the server holds it.
type StoredChain struct {
	// The latest stored link as the chain rule reads it; nil when the account
	// has published nothing.
	Head *ChainHead
	// The pinned account key (`account_identities`); nil when none is pinned.
	AccountPublicKey  []byte
	SuccessionVersion int64

	// Every id any stored link has revoked — the cumulative set, including
	// ids a later link cleared — with the time the first link revoking it
	// gave. What HealRevocations reads.
	revokedAt map[string]string
	// The ids with a `revoked_devices` row: revocations already recorded,
	// and — because the record and the purges commit together — purged.
	recorded map[string]bool
}

// HeadVersion is the latest stored version, 0 when there is none.
func (c StoredChain) HeadVersion() int64 {
	if c.Head == nil {
		return 0
	}
	return c.Head.Roster.RosterVersion
}

// CorruptChainError — a stored row the server itself wrote cannot be read as
// a chain. Not a failed read (retrying reads the same bytes) and not an
// answer: the account's chain needs a human.
type CorruptChainError struct{ Msg string }

func (e *CorruptChainError) Error() string { return "stored roster chain unreadable: " + e.Msg }

type storedLinkRow struct {
	RosterVersion int64   `json:"roster_version"`
	RosterBlob    string  `json:"roster_blob"`
	AccountSig    string  `json:"account_sig"`
	Cosig         *string `json:"cosig"`
}

// RosterChainQueries — the reads LoadStoredChain makes, in one batch.
func rosterChainQueries(userID string) []DBOp {
	return []DBOp{
		Query(
			`SELECT roster_version, roster_blob, account_sig, cosig
			   FROM device_rosters WHERE user_id = ? ORDER BY roster_version ASC`,
			userID,
		),
		Query(
			`SELECT account_public_key, succession_version FROM account_identities WHERE user_id = ?`,
			userID,
		),
		Query(`SELECT device_id FROM revoked_devices WHERE user_id = ?`, userID),
	}
}

// LoadStoredChain reads an account's stored chain and rebuilds the head the
// chain rule judges the next link against: the latest link, its hash, and
// every id any stored link has ever revoked.
//
// A LEADER READ, deliberately. The next link must extend the head as it is
// NOW; a follower a write behind would judge it against the link before, and
// answer "version gap" to a writer who is exactly right.
//
// The stored links are NOT re-verified. Each was verified by the chain rule
// before it was stored, and re-verifying every link on every write would make
// a long-lived account's writes linear in its history. What is re-derived is
// only what the rule needs: the head's hash and the cumulative revoked set.
func LoadStoredChain(userID string) (StoredChain, error) {
	out := StoredChain{revokedAt: map[string]string{}, recorded: map[string]bool{}}
	var rows []storedLinkRow
	var anchor []struct {
		AccountPublicKey  string `json:"account_public_key"`
		SuccessionVersion int64  `json:"succession_version"`
	}
	var recorded []struct {
		DeviceID string `json:"device_id"`
	}
	if err := DBQueryBatchInto(rosterChainQueries(userID), []interface{}{&rows, &anchor, &recorded}); err != nil {
		return out, err
	}
	for _, r := range recorded {
		out.recorded[r.DeviceID] = true
	}
	if len(anchor) > 0 {
		key, err := base64.StdEncoding.DecodeString(anchor[0].AccountPublicKey)
		if err != nil || len(key) != ed25519PublicBytes {
			return out, &CorruptChainError{Msg: "pinned account key is not a 32-byte base64 key"}
		}
		out.AccountPublicKey = key
		out.SuccessionVersion = anchor[0].SuccessionVersion
	}
	if len(rows) == 0 {
		return out, nil
	}
	revokedEver := map[string]bool{}
	for i, r := range rows {
		if r.RosterVersion != int64(i+1) {
			return out, &CorruptChainError{Msg: fmt.Sprintf("versions are not contiguous from 1 (row %d is %d)", i, r.RosterVersion)}
		}
		if i == len(rows)-1 {
			break
		}
		entries, err := RevokedEntriesFromBlob(r.RosterBlob)
		if err != nil {
			return out, &CorruptChainError{Msg: err.Error()}
		}
		for _, e := range entries {
			revokedEver[e.DeviceID] = true
			out.noteRevoked(e)
		}
	}
	last := rows[len(rows)-1]
	if last.Cosig == nil {
		return out, &CorruptChainError{Msg: fmt.Sprintf("version %d has no co-signature", last.RosterVersion)}
	}
	link, err := ParseRosterBlob(last.RosterBlob, last.AccountSig, *last.Cosig)
	if err != nil {
		return out, &CorruptChainError{Msg: err.Error()}
	}
	if link.RosterVersion != last.RosterVersion || link.UserID != userID {
		return out, &CorruptChainError{Msg: "the latest link does not match its row"}
	}
	for _, r := range link.Revoked {
		revokedEver[r.DeviceID] = true
		out.noteRevoked(r)
	}
	out.Head = &ChainHead{Roster: link, Hash: RosterLinkHash(link), RevokedEver: revokedEver}
	return out, nil
}

// noteRevoked keeps the first revocation time seen for an id: the link that
// revoked it, not a later one that merely kept listing it.
func (c *StoredChain) noteRevoked(e RevokedEntry) {
	if _, seen := c.revokedAt[e.DeviceID]; !seen {
		c.revokedAt[e.DeviceID] = e.RevokedAt
	}
}

// =============================================================================
// The healer
// =============================================================================

// HealRevocations records and purges every revocation the stored chain has
// made — and, when given, the links this writer has just stored — that the
// server has no `revoked_devices` row for.
//
// WHY IT EXISTS. The purges are a separate commit from the roster (see
// PurgeRevokedDevices for why they come second). A process that dies between
// the two leaves a revoked device with its credential, its prekeys and its
// push rows. The writer's retry used to finish them — but only its OWN retry,
// and only while its link was still the head: once another link landed, the
// retry answered "rolled back" and the purge was never run. And if a later
// link then cleared the id from the revoked list, nothing on the server said
// the device had ever been removed: it read as registered again.
//
// WHERE IT RUNS. Every roster writer calls it right after loading the chain,
// before its own commit — on every path, whatever the chain rule then says —
// and again after its commit for the revocations its link adds. So a lost
// purge is repaired by the next roster write of any kind, and a link that
// clears an id can only be committed by a writer that has just recorded that
// id's revocation (its head listed the id). That is what lets DeviceStanding
// read only the latest link and still never answer "registered" for a device
// the chain removed.
//
// Idempotent: a recorded id is skipped, and every purge statement is one a
// retry can repeat. The ids healed are marked recorded on `c`, so the second
// call of one invocation does not repeat the first.
func HealRevocations(userID string, c *StoredChain, links ...RosterLink) error {
	if c.recorded == nil {
		c.recorded = map[string]bool{}
	}
	var missing []RevokedEntry
	queued := map[string]bool{}
	ids := make([]string, 0, len(c.revokedAt))
	for id := range c.revokedAt {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if !c.recorded[id] {
			queued[id] = true
			missing = append(missing, RevokedEntry{DeviceID: id, RevokedAt: c.revokedAt[id]})
		}
	}
	fromChain := len(missing)
	for _, l := range links {
		for _, r := range l.Revoked {
			if !c.recorded[r.DeviceID] && !queued[r.DeviceID] {
				queued[r.DeviceID] = true
				missing = append(missing, r)
			}
		}
	}
	if len(missing) == 0 {
		return nil
	}
	if fromChain > 0 {
		// A stored link's revocation with no record: a purge an earlier
		// writer did not finish, or one a concurrent writer is finishing now.
		LogInfo(fmt.Sprintf("roster: recording %d revocation(s) the stored chain made and the server had not recorded", fromChain))
	}
	if err := PurgeRevokedDevices(userID, missing); err != nil {
		return err
	}
	for _, m := range missing {
		c.recorded[m.DeviceID] = true
	}
	return nil
}

// UnrecordedRevocations — the ids HealRevocations would purge for the stored
// chain alone, sorted. For tests and logs.
func (c StoredChain) UnrecordedRevocations() []string {
	var out []string
	for id := range c.revokedAt {
		if !c.recorded[id] {
			out = append(out, id)
		}
	}
	sort.Strings(out)
	return out
}

// AckChainLoadError answers a LoadStoredChain failure: a failed read is a
// STORAGE_ERROR with the retryability its code implies; a corrupt chain is a
// SERVER_ERROR nobody should retry.
func AckChainLoadError(context string, err error) {
	// A type assertion, not errors.As: the error is never wrapped, and TinyGo's
	// reflect subset is not somewhere to take a needless dependency.
	if corrupt, ok := err.(*CorruptChainError); ok {
		LogError(context + ": " + corrupt.Error())
		AckError("SERVER_ERROR", context+": "+corrupt.Error(), false)
		return
	}
	AckDBError(context, err)
}

// AckChainStep answers a link the chain rule did not extend.
//
// Two kinds of "no", and they must stay two, because the client acts on the
// difference:
//
//   - CONFLICT: the chain moved under the writer — a version gap, a previous
//     hash that is no longer the head, a link at a version already taken. The
//     writer rebuilds on the new head and signs again.
//   - AUTH_FORBIDDEN: the link is not authorized, and rebuilding cannot fix
//     it — a co-signer that is not active, a signature that does not verify,
//     a revoked id brought back.
//
// `details.reason` carries the rule's own refusal name, the same string a
// device logs for the same link.
func AckChainStep(step ChainStep) {
	switch step.Kind {
	case StepRolledBack:
		AckErrorWithDetails("CONFLICT", "roster_version is behind the current version", false,
			map[string]interface{}{"reason": StepRolledBack, "head_version": step.HeadVersion})
	case StepEquivocation:
		AckErrorWithDetails("CONFLICT", "a different roster is already stored at this version", false,
			map[string]interface{}{"reason": StepEquivocation, "version": step.Version})
	case StepRefused:
		details := map[string]interface{}{"reason": step.Reason, "version": step.Version}
		switch step.Reason {
		case RefuseVersionGap, RefusePrevHashMismatch:
			AckErrorWithDetails("CONFLICT", "roster link does not extend the current head: "+step.Reason, false, details)
		case RefuseDeviceLimit:
			// Its own code, not a signature or an authority: the link is sound
			// and cannot be made sound by signing it again. The limit rides with
			// it, so a phone says the number it was refused at.
			AckDeviceLimit(step.Version)
		default:
			AckErrorWithDetails("AUTH_FORBIDDEN", "roster link refused: "+step.Reason, false, details)
		}
	default:
		// Extended and unchanged are not refusals; answering one here would be
		// a caller bug, and a silent success would hide it.
		AckError("SERVER_ERROR", "AckChainStep called with a non-refusal ("+step.Kind+")", false)
	}
}

// DeviceLimitCode is the code of an account that holds as many active devices
// as it may (WireMaxDevicesPerAccount). Final: nothing retried, nothing signed
// again; a device must be removed first.
const DeviceLimitCode = "DEVICE_LIMIT"

// AckDeviceLimit answers a device that would be one more than an account may
// hold, with the limit. `version` is the roster version the refused link would
// have been (0 when no link exists yet: a join request refused up front).
func AckDeviceLimit(version int64) {
	AckErrorWithDetails(DeviceLimitCode,
		"this account already holds the most devices it may", false,
		map[string]interface{}{"reason": RefuseDeviceLimit, "version": version, "limit": WireMaxDevicesPerAccount})
}

// NewlyRevoked — the entries `next` revokes that `head` did not already list:
// the devices this link removes.
func NewlyRevoked(head *ChainHead, next RosterLink) []RevokedEntry {
	before := map[string]bool{}
	if head != nil {
		for _, r := range head.Roster.Revoked {
			before[r.DeviceID] = true
		}
	}
	var out []RevokedEntry
	for _, r := range next.Revoked {
		if !before[r.DeviceID] {
			out = append(out, r)
		}
	}
	return out
}

// ActiveDeviceKey — the I_dev public key of a device that may act for the
// account now: active in the head, with a registered credential, and not
// lapsed by the database clock. The key an approval challenge, a
// denial, a recovery cancel or a vanish must verify under.
//
// The answer is one of three, and the caller names each: `standing` is
// "active", "not_active" (no such device in the head, or no credential), or
// "expired" (listed, and lapsed: no authority). `err` only when the read
// failed. `registeredAtMs` is when the device joined — a recovery cancel
// counts only from a device that was there before the recovery began.
//
// The key comes from `device_credentials`, not from anything the caller sent:
// a device's keys never change under its id (a renewal keeps them, and
// `CredentialRowUpdate` holds them in its WHERE), and the credential was written only by
// genesis, approve or recovery.complete, each of which checked it against a
// roster's entry first.
//
// `suite` is the device's credential's cipher suite (migration 0172): the field
// after the label of every action it signs. The caller verifies
// under it and under nothing a request carried. A row that names none is a
// corrupt store, never the current suite.
func ActiveDeviceKey(head *ChainHead, userID, deviceID string) (pub []byte, suite int64, registeredAtMs int64, standing string, err error) {
	if head == nil || deviceID == "" || !head.Roster.HasDevice(deviceID) {
		return nil, 0, 0, "not_active", nil
	}
	var rows []struct {
		Ed25519Pub     string   `json:"ed25519_pub"`
		Suite          int64    `json:"suite"`
		RegisteredAtMs *int64   `json:"registered_at_ms"`
		Lapsed         *float64 `json:"lapsed"`
	}
	if err := DBQueryV2(
		`SELECT ed25519_pub, suite, registered_at_ms,
		        (expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) AS lapsed
		   FROM device_credentials WHERE user_id = ? AND device_id = ? LIMIT 1`,
		[]interface{}{userID, deviceID}, &rows,
	); err != nil {
		return nil, 0, 0, "", err
	}
	if len(rows) == 0 {
		return nil, 0, 0, "not_active", nil
	}
	key, decodeErr := base64.StdEncoding.DecodeString(rows[0].Ed25519Pub)
	if decodeErr != nil || len(key) != ed25519PublicBytes {
		return nil, 0, 0, "", &CorruptChainError{Msg: "stored ed25519_pub for " + deviceID + " is not a 32-byte key"}
	}
	// Absent is not "not lapsed", and absent is not "joined at 0": a row
	// without either is not an answer.
	if rows[0].Lapsed == nil || rows[0].RegisteredAtMs == nil {
		return nil, 0, 0, "", &CorruptChainError{Msg: "the credential row for " + deviceID + " lacks registered_at_ms or the lapse comparison"}
	}
	if err := RequireKnownSuite(rows[0].Suite, "the credential row for "+deviceID); err != nil {
		return nil, 0, 0, "", &CorruptChainError{Msg: err.Error()}
	}
	if *rows[0].Lapsed != 0 {
		return key, rows[0].Suite, *rows[0].RegisteredAtMs, "expired", nil
	}
	return key, rows[0].Suite, *rows[0].RegisteredAtMs, "active", nil
}

// ReasonSignerExpired — a device that lapsed signed an action that needs
// authority.
const ReasonSignerExpired = "signer_expired"

// DecodeB64 decodes standard base64 of an exact length (`length` < 0: any
// non-empty length). ok is false for anything else.
//
// STRICT: padding bits must be zero. Lenient
// decoding maps several texts to the same bytes, so a value remembered by its
// text — a spent nonce — could be replayed under another spelling. Every
// encoder this server talks to writes the canonical form.
func DecodeB64(s string, length int) ([]byte, bool) {
	if s == "" {
		return nil, false
	}
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil || len(b) == 0 || (length >= 0 && len(b) != length) {
		return nil, false
	}
	return b, true
}

// ParseLinkRequest reads a request's roster fields as a link and checks it is
// the caller's, at the version the request states. On failure it has acked
// and returns ok=false.
func ParseLinkRequest(caller string, version int64, blob, accountSig, cosig string) (RosterLink, bool) {
	link, err := ParseRosterBlob(blob, accountSig, cosig)
	if err != nil {
		AckUnreadable(err)
		return link, false
	}
	if link.UserID != caller {
		AckError("AUTH_FORBIDDEN", "the roster is not the caller's account", false)
		return link, false
	}
	if link.RosterVersion != version {
		AckError("VALIDATION_FAILED", "roster_version does not match the roster blob", false)
		return link, false
	}
	return link, true
}

// A roster row, written only if `guard` (an SQL condition over its args)
// holds — so a write that depends on some other state (a request still
// pending, a recovery not cancelled) cannot land after that state moved.
// `INSERT OR IGNORE`: the (user_id, roster_version) key refuses a second link
// at a version, and the caller reads rows_affected to learn it lost.
//
// `created_at` is the link's own signed `issued_at` — the day —
// never a time a client sent or the moment this ran: `roster.fetch` serves it
// to any signed-in caller, and a renewal is written only while its owner holds
// the phone.
func RosterRowOp(userID string, l RosterLink, blob, guard string, guardArgs ...interface{}) DBOp {
	b64 := base64.StdEncoding.EncodeToString
	args := []interface{}{userID, l.RosterVersion, blob, b64(l.AccountSig), b64(l.Cosig), l.IssuedAt}
	if guard == "" {
		return Exec(
			`INSERT OR IGNORE INTO device_rosters
			   (user_id, roster_version, roster_blob, account_sig, cosig, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			args...,
		)
	}
	return Exec(
		`INSERT OR IGNORE INTO device_rosters
		   (user_id, roster_version, roster_blob, account_sig, cosig, created_at)
		 SELECT ?, ?, ?, ?, ?, ? WHERE `+guard,
		append(args, guardArgs...)...,
	)
}

// removalRosterRowOp is RosterRowOp for a link that removes devices: the row is written only while
// the removal's profile version is the stored head, and under the caller's guard.
func removalRosterRowOp(userID string, l RosterLink, blob string, removal Cond, guard string, guardArgs ...interface{}) DBOp {
	b64 := base64.StdEncoding.EncodeToString
	args := []interface{}{userID, l.RosterVersion, blob, b64(l.AccountSig), b64(l.Cosig), l.IssuedAt}
	args = append(args, removal.Args...)
	if guard == "" {
		return Exec(
			`INSERT OR IGNORE INTO device_rosters
			   (user_id, roster_version, roster_blob, account_sig, cosig, created_at)
			 SELECT ?, ?, ?, ?, ?, ? WHERE `+RemovalProfileCondSQL,
			args...,
		)
	}
	return Exec(
		`INSERT OR IGNORE INTO device_rosters
		   (user_id, roster_version, roster_blob, account_sig, cosig, created_at)
		 SELECT ?, ?, ?, ?, ?, ? WHERE `+RemovalProfileCondSQL+` AND `+guard,
		append(args, guardArgs...)...,
	)
}

// RosterRowIsOurs — the SQL condition "the row at this link's version is this
// link", for the statements that must follow the roster into the same commit
// only if it was this roster that landed. The two signatures identify the
// link: `account_sig` covers the base form and the co-signature.
func RosterRowIsOurs(userID string, l RosterLink) (string, []interface{}) {
	b64 := base64.StdEncoding.EncodeToString
	return `EXISTS (SELECT 1 FROM device_rosters
	                 WHERE user_id = ? AND roster_version = ? AND account_sig = ? AND cosig = ?)`,
		[]interface{}{userID, l.RosterVersion, b64(l.AccountSig), b64(l.Cosig)}
}

// CredentialRowOp — the `device_credentials` row for a credential a roster
// has just made active, stamped with the database clock (migration 0059: where
// the device's view of forward-secret history begins), written only if the
// roster that lists it is the one that landed (RosterRowIsOurs). A losing
// writer must not leave a credential behind for a device no stored roster
// lists.
//
// Plain INSERT, not OR IGNORE: every caller has already established that the
// device has no credential, so a row that exists is a real conflict and must
// roll the whole write back rather than be quietly kept.
//
// The delivery key is written beside it, in its own two columns, as the
// keys a reader checks against the credential's commitment (DeliveryKeys).
func CredentialRowOp(userID string, c SignedDeviceCredential, keys DeliveryKeys, deviceName string, l RosterLink) DBOp {
	b64 := base64.StdEncoding.EncodeToString
	guard, guardArgs := RosterRowIsOurs(userID, l)
	args := []interface{}{
		userID, c.DeviceID, b64(c.Ed25519Pub), b64(c.X25519Pub), b64(c.MlkemPub),
		b64(c.AccountSig), c.CreatedAt, c.ExpiresAt, deviceName, c.Suite,
		b64(keys.X25519Pub), b64(keys.MlkemPub),
	}
	return Exec(
		`INSERT INTO device_credentials
		   (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub, account_sig,
		    created_at, expires_at, device_name, suite, delivery_x25519_pub, delivery_mlkem_pub,
		    registered_at_ms)
		 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (unixepoch('now') * 1000) WHERE `+guard,
		append(args, guardArgs...)...,
	)
}

// DeliveryKeys — a device's delivery key, the two public halves
// (deliveryKey.ts): what a deposit to it is sealed to. Travels beside
// the credential, which commits to it (DeliveryKeysHash).
type DeliveryKeys struct {
	X25519Pub []byte
	MlkemPub  []byte
}

// Refusal reasons of the delivery keys a request carries beside a credential.
const (
	ReasonDeliveryKeysMissing  = "delivery_keys_missing"
	ReasonDeliveryKeysMismatch = "delivery_keys_mismatch"
)

// ReadDeliveryKeys reads the delivery keys a request carries beside a
// credential (standard base64, as every key field) and holds them to the
// credential's commitment. The reason is "" when they are the keys it commits
// to; otherwise ReasonDeliveryKeysMissing (absent or not base64) or
// ReasonDeliveryKeysMismatch (any other keys, a wrong length included).
func ReadDeliveryKeys(x25519B64, mlkemB64 string, c DeviceCredential) (DeliveryKeys, string) {
	x, errX := base64.StdEncoding.DecodeString(x25519B64)
	m, errM := base64.StdEncoding.DecodeString(mlkemB64)
	if x25519B64 == "" || mlkemB64 == "" || errX != nil || errM != nil {
		return DeliveryKeys{}, ReasonDeliveryKeysMissing
	}
	if !DeliveryKeysMatch(c, x, m) {
		return DeliveryKeys{}, ReasonDeliveryKeysMismatch
	}
	return DeliveryKeys{X25519Pub: x, MlkemPub: m}, ""
}

// ServedDeliveryKeysHash — the commitment a stored credential carries,
// recomputed from the delivery keys stored beside it (the hash is never stored
// twice), as standard base64; "" for a row holding no delivery keys of the
// right lengths. A reader needs it to rebuild the bytes I_acct signed.
func ServedDeliveryKeysHash(suite int64, x25519B64, mlkemB64 string) string {
	x, errX := base64.StdEncoding.DecodeString(x25519B64)
	m, errM := base64.StdEncoding.DecodeString(mlkemB64)
	if errX != nil || errM != nil || len(x) != x25519PublicBytes || len(m) != mlkemPublicBytes {
		return ""
	}
	return base64.StdEncoding.EncodeToString(DeliveryKeysHash(suite, x, m))
}

// AddsOnly reports whether `next` adds `added` (under exactly the entry its
// credential makes) and no other device: every other device it lists
// is one the head already lists, under the same entry. What it revokes is not
// judged here — a recovery revokes the lost devices by default.
func AddsOnly(head, next RosterLink, added string, addedCred DeviceCredential) bool {
	if head.HasDevice(added) {
		return false
	}
	e, ok := next.Entry(added)
	if !ok || !EntryDescribes(e, addedCred) {
		return false
	}
	for _, d := range next.Devices {
		if d.DeviceID == added {
			continue
		}
		prev, ok := head.Entry(d.DeviceID)
		if !ok || !sameEntry(prev, d) {
			return false
		}
	}
	return true
}

// KeepsOnlyHeadDevices reports whether every device `next` lists is one the
// head already lists, under the same credential hash — whether the link adds
// no device. A device joins an account only through
// `device.approve` (the owner's code check) or `recovery.complete` (the 24
// hours every device gets to cancel it); a link that adds one anywhere else
// is a way around both. A changed credential hash under a known id is an
// addition too: the id is the same, the keys are not.
func KeepsOnlyHeadDevices(head, next RosterLink) bool {
	for _, d := range next.Devices {
		prev, ok := head.Entry(d.DeviceID)
		if !ok || !sameEntry(prev, d) {
			return false
		}
	}
	return true
}

// ReasonDeviceIDTaken — a device id another account holds a live credential
// under.
const ReasonDeviceIDTaken = "device_id_taken"

// AckIfDeviceIDHeldElsewhere refuses a device id that another account holds a
// live credential under, and reports whether it acked (the caller stops).
//
// WHY DEVICE IDS ARE ONE NAMESPACE. Every key mailbox (sender-key and
// archive-key envelopes) is keyed on the recipient's device id alone, and a
// revocation empties a device's mailbox by that id. Device ids are random and
// client-chosen, and readable by anyone through `roster.chain` — so without
// this an attacker could make an account whose genesis names a victim's device
// id, revoke it, and empty the victim's mailbox across every conversation. Asked
// where a device id first enters (a genesis, a join request, a recovery); the
// unique index of migration 0104 holds it for every commit after, a race
// included. An honest device never meets this: its id is 16 random bytes.
func AckIfDeviceIDHeldElsewhere(context, userID, deviceID string) bool {
	var held []struct {
		DeviceID string `json:"device_id"`
	}
	if err := DBQueryV2(
		`SELECT device_id FROM device_credentials WHERE device_id = ? AND user_id != ? LIMIT 1`,
		[]interface{}{deviceID, userID}, &held,
	); err != nil {
		AckDBError(context+": device id lookup failed", err)
		return true
	}
	if len(held) > 0 {
		AckReason("CONFLICT", ReasonDeviceIDTaken, false, nil)
		return true
	}
	return false
}

// ReasonAdditionsOnlyByApproval — the refusal of a link that adds a device
// outside device.approve and recovery.complete.
const ReasonAdditionsOnlyByApproval = "additions_only_by_approval"

// AckReason answers with a stable machine-readable reason: the message IS the
// reason, and `details.reason` repeats it, so a client can match either.
func AckReason(code, reason string, retryable bool, extra map[string]interface{}) {
	details := map[string]interface{}{"reason": reason}
	for k, v := range extra {
		details[k] = v
	}
	AckErrorWithDetails(code, reason, retryable, details)
}

// =============================================================================
// Revocation purges (from device-revoke)
// =============================================================================

// RevokePurgeOps — what makes a revocation bite on the paths the roster alone
// does not reach, for one device. In order, and the order is the point:
//
//  1. The revocation is RECORDED for good (migration 0065). A roster can later
//     drop the entry ("clear from Removed"), after which nothing else could
//     tell this device from a new one not yet registered. First, so there is
//     no moment with the credential gone and the revocation unrecorded.
//  2. Its PREKEYS go. A peer could otherwise still fetch its bundle and begin
//     a handshake with a device the account has disowned, consuming a one-time
//     prekey on the way.
//  3. Its CREDENTIAL goes, so `prekeys.publish` refuses it — a revoked device
//     that still holds its keys could otherwise re-seed the bundle in (2) as
//     fast as it is closed. Its three public keys are copied first, into a
//     table no reader of credentials sees (`revoked_device_keys`, migration
//     0158), and only while a session of it is still owed an end: they are
//     what the device ending that session checks the binding signature under
//     (device-sessions-owed). In this commit, so there
//     is no moment with the credential gone and the keys not kept.
//  4. Its PUSH goes with its MAILBOX (6, below): every wake is sent to the
//     topic a device named on its mailbox row, so the row's purge
//     is what stops the removed phone being woken; the wakes of the account
//     read the device's standing besides (PushStandingSQL), which the
//     revocation record of (1) ends at once. Orama's `push_devices` is read
//     and written by nothing of ours (emptied by migration 0314).
//
// Every statement is idempotent, so a retry that re-runs them costs nothing.
// Fifteen per device (purgeDevicesPerCommit keeps a batch under the host's cap).
func RevokePurgeOps(userID, deviceID, revokedAt string) []DBOp {
	return append([]DBOp{
		Exec(`INSERT OR IGNORE INTO revoked_devices (user_id, device_id, revoked_at) VALUES (?, ?, ?)`,
			userID, deviceID, revokedAt),
		Exec(`DELETE FROM user_one_time_prekeys WHERE user_id = ? AND device_id = ?`, userID, deviceID),
		Exec(`DELETE FROM user_signed_prekeys WHERE user_id = ? AND device_id = ?`, userID, deviceID),
		// Its rotation mark goes with its pair (migration 0149): the
		// high-water mark exists only for a device that can still publish, and
		// a mark outliving its device would be a row about an account's device
		// that nothing else holds.
		Exec(`DELETE FROM signed_prekey_marks WHERE user_id = ? AND device_id = ?`, userID, deviceID),
		// The keys outlive the credential only for a session still owed an
		// end: a removed device that never bound, or whose session was ended,
		// leaves nothing of itself behind. A retry after the credential went
		// copies nothing, and one after the copy keeps it.
		Exec(`INSERT OR IGNORE INTO revoked_device_keys (user_id, device_id, ed25519_pub, x25519_pub, mlkem_pub, suite)
		      SELECT c.user_id, c.device_id, c.ed25519_pub, c.x25519_pub, c.mlkem_pub, c.suite
		        FROM device_credentials c
		       WHERE c.user_id = ? AND c.device_id = ?
		         AND EXISTS (SELECT 1 FROM device_session_bindings b
		                      WHERE b.user_id = c.user_id AND b.device_id = c.device_id
		                        AND b.session_ended_at IS NULL)`,
			userID, deviceID),
		Exec(`DELETE FROM device_credentials WHERE user_id = ? AND device_id = ?`, userID, deviceID),
		// 5. Its KEY MAILBOX: archive-key envelopes sealed to it and not yet
		//    fetched (a pruned lapsed device included). A private
		//    group's sender keys are deposits in the device's own mailbox,
		//    purged with it below. Nobody will open them, and a phone that
		//    lapsed in a drawer must not find a stack of keys waiting for it. The id alone names the
		//    rows because device ids are one namespace across accounts while a
		//    credential is live (`AckIfDeviceIDHeldElsewhere`, migration 0104).
		Exec(`DELETE FROM archive_key_shares WHERE recipient_device_id = ?`, deviceID),
		//    And the envelopes it SENT and nobody acked: their recipients keep each one waiting
		//    while they cannot judge its sender, which a removed device never is again, and an
		//    unacked share hides its want from every other holder (oh.ShareHidesWantSQL). Left
		//    here, the member it was sealed to waited for that key for good.
		//    The sender's siblings' envelopes stay.
		Exec(`DELETE FROM archive_key_shares WHERE sender_user_id = ? AND sender_device_id = ?`, userID, deviceID),
		// 6. Its MAILBOX and its DOORS: the deposits sealed to it, which
		//    nobody will pull, and the doors it issued, which must take no
		//    deposit more for a device that is gone.
		// NOT its session binding (devicesession.go): that is how its session
		// stays known as this removed device's — refused whatever device it
		// names — until the account's devices end it at the gateway
		// (device-sessions-owed, `session_ended_at`).
	}, MailboxDevicePurgeOps(userID, deviceID)...)
}

// purgeDevicesPerCommit keeps a purge batch inside the host's cap of 100
// statements per batch (TOO_MANY_STATEMENTS is deterministic past it):
// fifteen per device, so six devices are 90.
const purgeDevicesPerCommit = 6

// PurgeRevokedDevices runs the purges for every revoked device, each device's
// statements in one commit with the others of its chunk. Called AFTER the
// roster that revokes them is stored: if the process dies in between, the
// world holds a roster that omits the device and stale rows nobody who reads
// the roster will use — recoverable by the retry, and safe. The reverse would
// delete a device's bundle while the roster still lists it.
func PurgeRevokedDevices(userID string, revoked []RevokedEntry) error {
	for start := 0; start < len(revoked); start += purgeDevicesPerCommit {
		end := start + purgeDevicesPerCommit
		if end > len(revoked) {
			end = len(revoked)
		}
		var ops []DBOp
		for _, r := range revoked[start:end] {
			ops = append(ops, RevokePurgeOps(userID, r.DeviceID, r.RevokedAt)...)
		}
		if _, err := DBTransaction(ops); err != nil {
			return err
		}
	}
	return nil
}

// =============================================================================
// Announcements
// =============================================================================

// AccountTopic is the topic every device of an account is subscribed to.
func AccountTopic(userID string) string { return "user/" + userID + "/account" }

// AccountEvent — one durable event on the account topic, and what its live
// wake carries. `Data` is the event's payload; `DataSQL`, when set, is an SQL
// expression (with `DataArgs`) that computes the payload's JSON text inside
// the same commit — for a payload that must be exactly what the database
// holds after the write, like a failure count.
type AccountEvent struct {
	Type     string
	Data     interface{}
	DataSQL  string
	DataArgs []interface{}
	IDs      map[string]string
}

// AccountEventsOps — `events` on the account topic, each at its own seq,
// written ONLY while `guard` (an SQL condition over `guardArgs`; "" for
// always) holds, and last one read of the topic's seq, for the wakes.
//
// THE GUARD IS THE POINT. An event says a state
// changed; it must not be written by a commit whose guarded write changed
// nothing — "join_answered: denied" for a request an approval took a moment
// earlier, a second "join_requested" for a request already open. So the
// caller passes the condition that holds exactly when ITS write landed (the
// new state, as its write left it), and the seq bump and the event insert are
// both conditional on it: a commit that changed nothing allocates no seq and
// writes no event.
//
// The seed of the seq row is unconditional: an empty counter for a topic is
// no statement about anything.
func AccountEventsOps(userID string, events []AccountEvent, guard string, guardArgs ...interface{}) []DBOp {
	topic := AccountTopic(userID)
	if guard == "" {
		guard = "1"
	}
	ops := []DBOp{Exec(`INSERT INTO event_seq (topic, next_seq) VALUES (?, 0) ON CONFLICT(topic) DO NOTHING`, topic)}
	for _, e := range events {
		dataSQL := "?"
		dataArgs := e.DataArgs
		if e.DataSQL != "" {
			dataSQL = e.DataSQL
		} else {
			// Payloads are maps of strings and numbers; Marshal cannot fail on them.
			data, _ := json.Marshal(e.Data)
			dataArgs = []interface{}{string(data)}
		}
		bumpArgs := append([]interface{}{topic}, guardArgs...)
		insertArgs := append([]interface{}{topic, topic, e.Type}, dataArgs...)
		insertArgs = append(insertArgs, guardArgs...)
		ops = append(ops,
			Exec(`UPDATE event_seq SET next_seq = next_seq + 1 WHERE topic = ? AND `+guard, bumpArgs...),
			Exec(
				`INSERT INTO events (topic, seq, type, data, server_timestamp)
				 SELECT ?, `+SeqRefSQL()+`, ?, `+dataSQL+`, (unixepoch('now') * 1000) WHERE `+guard+`
				 ON CONFLICT(topic, seq) DO NOTHING`,
				insertArgs...,
			),
		)
	}
	return append(ops, SeqFetchOp(topic))
}

// WakeAccountEvents sends the live wakes for events AccountEventsOps wrote,
// given the result of its last op (the topic's seq after the commit). Call it
// only when the caller's guarded write landed: the events exist exactly then.
//
// After the commit, never before: a wake for an event that failed to land
// sends every device to fetch something that does not exist. And ONLY a wake:
// the events are already in the log at their seqs. (This used to go through
// PublishWakeMany, which allocated a SECOND seq and appended a SECOND, thinner
// copy of every event — every account event arrived twice.)
func WakeAccountEvents(userID string, events []AccountEvent, seqResult DBOpResult) {
	if len(events) == 0 {
		return
	}
	last := ExtractSeq(seqResult)
	if last < uint64(len(events)) {
		// The events committed; their seq did not read back. Devices catch up
		// on their next sync.deltas; say so rather than guess a seq.
		LogError(fmt.Sprintf("account events committed but the topic seq read back as %d: no live wake sent", last))
		return
	}
	topic := AccountTopic(userID)
	now := NowMillis()
	msgs := make([]TopicMessage, 0, len(events))
	for i, e := range events {
		seq := last - uint64(len(events)-1-i)
		msgs = append(msgs, TopicMessage{Topic: topic, Data: WrapWake(topic, WakeUp{
			Topic: topic, Seq: seq, Type: e.Type, IDs: e.IDs, ServerTimestamp: now,
		})})
	}
	if !PubSubPublishBatch(msgs) {
		LogError("account wake publish failed; devices catch up on their next sync.deltas")
	}
}

// RosterChangedEvent — `roster.changed` for the account's own devices. The
// version rides along so a receiver can record HOW far behind its cache is
// rather than only that it is.
func RosterChangedEvent(userID string, version int64) AccountEvent {
	return AccountEvent{
		Type: "roster.changed",
		Data: map[string]interface{}{"user_id": userID, "roster_version": version},
		IDs:  map[string]string{"user_id": userID},
	}
}

// RosterCommit — one roster writer's commit: the link's row, what must land
// with it, and the account-topic events that say it landed.
type RosterCommit struct {
	UserID string
	Link   RosterLink
	Blob   string
	// The condition the roster row itself is written under (RosterRowOp).
	Guard     string
	GuardArgs []interface{}
	// The removal's profile version, held to the stored head (RemovalProfileGuard); Cond{} for a link that removes nobody.
	Removal Cond
	// Statements that must commit with the roster, each guarded by
	// RosterRowIsOurs so a losing writer leaves none of them behind.
	With []DBOp
	// Events on the account topic besides `roster.changed`.
	Events []AccountEvent
}

// CommitRoster writes the roster, `With`, and the account-topic events —
// `roster.changed` first — in ONE commit, the events guarded by
// RosterRowIsOurs so they exist only if this link is the one stored. `landed`
// reports whether this write stored it (the row's rows_affected); the wakes
// are sent only then.
//
// Nothing here reaches the account's contacts: that is RosterAnnouncement,
// in commits of its own, because a contact list has no bound and the host's
// batch does (MaxBatchOps = 100). The roster write never waits on it, and
// never fails because of it.
func CommitRoster(c RosterCommit) (landed bool, result DBTransactionResult, err error) {
	ours, oursArgs := RosterRowIsOurs(c.UserID, c.Link)
	events := append([]AccountEvent{RosterChangedEvent(c.UserID, c.Link.RosterVersion)}, c.Events...)
	ops := []DBOp{RosterRowOp(c.UserID, c.Link, c.Blob, c.Guard, c.GuardArgs...)}
	if c.Removal.SQL != "" {
		ops[0] = removalRosterRowOp(c.UserID, c.Link, c.Blob, c.Removal, c.Guard, c.GuardArgs...)
	}
	ops = append(ops, c.With...)
	ops = append(ops, AccountEventsOps(c.UserID, events, ours, oursArgs...)...)
	result, err = DBTransaction(ops)
	if err != nil {
		return false, result, err
	}
	if len(result.Results) != len(ops) {
		return false, result, &DBError{Op: "db_transaction", Code: DBCodeMalformedEnvelope,
			Message: fmt.Sprintf("roster commit: %d results for %d statements", len(result.Results), len(ops))}
	}
	if result.Results[0].RowsAffected == 0 {
		return false, result, nil
	}
	WakeAccountEvents(c.UserID, events, result.Results[len(ops)-1])
	return true, result, nil
}

// RosterAnnouncement — the account's CONTACTS, who hear on their per-user
// digest that its device set moved (a device change is VISIBLE, not
// discovered). The account's own devices hear on the account topic, in the
// roster's own commit (CommitRoster).
type RosterAnnouncement struct {
	ContactTopics []string
}

// RosterAnnouncementFor reads who to tell. ok is false when the read failed:
// "no contacts" and "could not find out" are different facts.
func RosterAnnouncementFor(userID string) (RosterAnnouncement, bool) {
	topics, ok := ContactFeedTopicsForUserStrict(userID)
	if !ok {
		return RosterAnnouncement{}, false
	}
	return RosterAnnouncement{ContactTopics: topics}, true
}

// AnnounceReport — how many contact topics heard, and how many did not. Both
// go in the writer's ack: the writer is the one party positioned to notice a
// device change that reached nobody, and "announced to 0" must not be read as
// "had 0 contacts" when it was a failure.
type AnnounceReport struct {
	Announced int
	Failed    int
	// SeatsFreed / SeatsOwed — what FreeRevokedSeats did for the devices this
	// write removed: Space seats freed, and seats still owed a free
	// or an SFU release that space-reap finishes.
	SeatsFreed int
	SeatsOwed  int
	// SeatsUnread — the seats of the removed devices could not be read. The
	// counts are then unknown, not 0: AckFields carries `seats_unread` and
	// omits `seats_freed` and `seats_owed`. space-reap frees the seats.
	SeatsUnread bool
}

// AckFields — the report as ack fields.
func (r AnnounceReport) AckFields(into map[string]interface{}) map[string]interface{} {
	into["announced_topics"] = r.Announced
	into["unannounced_topics"] = r.Failed
	if r.SeatsUnread {
		// Not read: neither count is known, so neither is said.
		into["seats_unread"] = true
		return into
	}
	into["seats_freed"] = r.SeatsFreed
	into["seats_owed"] = r.SeatsOwed
	return into
}

// announceTopicsPerCommit — contacts per announcement commit. Each commit is
// four statements whatever its size (seed, bump, one multi-row insert, one
// seq read), so the host's 100-statement cap is never near; the size bounds
// the argument count and the wake batch (pubsub_publish_batch takes ~100).
const announceTopicsPerCommit = 50

// Send commits `roster.changed` on every contact's digest, in commits of
// `announceTopicsPerCommit` topics, and wakes each commit's topics with the
// seqs it allocated. A commit that fails is logged and counted, and the rest
// are still sent: the roster is stored, and an announcement that did not
// persist is a slower discovery (the contact's next roster fetch finds it),
// never a reason to fail — or to repeat — the write it reports.
func (a RosterAnnouncement) Send(userID string, version int64) AnnounceReport {
	var report AnnounceReport
	data := map[string]interface{}{"user_id": userID, "roster_version": version}
	ids := map[string]string{"user_id": userID}
	for start := 0; start < len(a.ContactTopics); start += announceTopicsPerCommit {
		end := start + announceTopicsPerCommit
		if end > len(a.ContactTopics) {
			end = len(a.ContactTopics)
		}
		chunk := a.ContactTopics[start:end]
		ops := SeqAllocOpsMany(chunk)
		ops = append(ops, appendEventsOp(chunk, "roster.changed", data), SeqFetchAllOp(chunk))
		result, err := DBTransaction(ops)
		if err != nil {
			LogError(fmt.Sprintf("roster announcement: %d contact topic(s) not announced: %s", len(chunk), err.Error()))
			report.Failed += len(chunk)
			continue
		}
		report.Announced += len(chunk)
		if len(result.Results) != len(ops) {
			LogError("roster announcement committed but its seqs did not read back: no live wake sent")
			continue
		}
		seqs := ExtractSeqs(result.Results[len(ops)-1])
		now := NowMillis()
		msgs := make([]TopicMessage, 0, len(chunk))
		for _, t := range chunk {
			seq := seqs[t]
			if seq == 0 {
				LogError("roster announcement: no seq read back for " + t + ": no live wake sent")
				continue
			}
			msgs = append(msgs, TopicMessage{Topic: t, Data: WrapWake(t, WakeUp{
				Topic: t, Seq: seq, Type: "roster.changed", IDs: ids, ServerTimestamp: now,
			})})
		}
		if len(msgs) > 0 && !PubSubPublishBatch(msgs) {
			LogError("roster announcement: wake publish failed; contacts catch up on their next sync.deltas")
		}
	}
	return report
}

// appendEventsOp — one event per topic, in ONE statement, each at the seq
// allocated for its topic earlier in the same commit.
func appendEventsOp(topics []string, eventType string, data interface{}) DBOp {
	dataBytes, _ := json.Marshal(data)
	const tuple = "(?, (SELECT next_seq FROM event_seq WHERE topic = ?), ?, ?, (unixepoch('now') * 1000))"
	rows := make([]string, 0, len(topics))
	args := make([]interface{}, 0, len(topics)*4)
	for _, t := range topics {
		rows = append(rows, tuple)
		args = append(args, t, t, eventType, string(dataBytes))
	}
	return Exec(
		"INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES "+strings.Join(rows, ", ")+
			" ON CONFLICT(topic, seq) DO NOTHING",
		args...,
	)
}

// FinishRoster — what every roster writer does after its link is stored (or
// found already stored, on its own retry): record and purge what the link
// revokes, free the Space seats the removed devices hold, then tell
// the contacts. The purge failing is an error the writer surfaces — its retry
// heals it. The seats are a best effort on the revocation's heels and never
// fail it: a seat that could not be freed, or whose SFU release did not land,
// is counted (SeatsOwed), and a seat list that could not be read is said
// (SeatsUnread: the ack carries `seats_unread` and no counts, never 0 freed or
// 0 owed); either way space-reap, once a minute,
// finishes the job. The read is skipped when the chain and the link revoke
// nothing. The announcement failing is only reported.
func FinishRoster(userID string, chain *StoredChain, link RosterLink, announce RosterAnnouncement) (AnnounceReport, error) {
	if err := HealRevocations(userID, chain, link); err != nil {
		return AnnounceReport{}, err
	}
	var freed, owed int
	unread := false
	if len(chain.revokedAt) > 0 || len(link.Revoked) > 0 {
		var err error
		freed, owed, err = FreeRevokedSeats(userID)
		if err != nil {
			LogError("roster: the Space seats of a removed device could not be read; space-reap frees them: " + err.Error())
			unread = true
		}
		// A removed device's group call seats are not left here: a
		// seat names no device, and nothing closes the removed device's call-cap
		// sockets: since Orama 0.4.6 a concealed capability is bound to no
		// device, so revoking the device does not reach its caps,
		// which live until they expire (CallCapTTLSeconds). Its seat ends by
		// the end rule, by silence at the reaper, or at the sweep; the other
		// parties drop its pair the moment they apply the removal (the client's
		// rule). The caps' life is their residual.
	}
	report := announce.Send(userID, link.RosterVersion)
	report.SeatsFreed = freed
	report.SeatsOwed = owed
	report.SeatsUnread = unread
	return report, nil
}

// =============================================================================
// The security alert
// =============================================================================

// PushSecurityAlert alerts every standing device of the account ("every
// request raises an alert") with the content-free `security_alert` wake (Wake), each on its own push topic: the placeholder "Security alert" and the
// device's tag, nothing more (no account id). It says
// no device name, no platform and no kind of event: a push crosses Apple's and
// the ntfy relay's servers, and "someone is recovering this account" is not
// something either needs to learn. The app, once opened, reads the event from the
// account topic.
//
// `deviceID` is the device the alert is about, when it is about one (a join
// request, a recovery started; a cancel sends none), "" when it is
// about none (wrong recovery words). The wake does not carry it (no id in a wake): it carries `p`, the position on the account's own topic of
// the newest event naming that device, the one the caller just committed
// (feedposition.go). The phone approving that very device by its own link
// reads the device from there and draws no banner for it; any
// other device's alert, and one with no position, is shown.
//
// Best effort, and said so: a failed push is logged, never swallowed, and
// never fails the operation it reports — the durable event on the account
// topic is the record, and alerts rest on an honest server anyway.
func PushSecurityAlert(userID, deviceID string) {
	w := Wake{Type: WakeSecurityAlert}
	if deviceID != "" {
		pos, err := FeedPosition(FeedRef{Topic: PositionAccount, Field: FieldDeviceID, Value: deviceID}, userID)
		if err != nil {
			// Sent without it: the alert itself is what matters, and the
			// phone shows an alert with no position.
			LogError("security alert: position not read: " + err.Error())
		}
		w.Position = pos
	}
	if _, err := SendAccountWake("security alert", userID, "", w, WakeOpts{}); err != nil {
		LogError("security alert: not sent: " + err.Error())
	}
}

// B64Encode is standard base64.
func B64Encode(b []byte) string { return base64.StdEncoding.EncodeToString(b) }
