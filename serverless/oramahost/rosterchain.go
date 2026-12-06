package oramahost

// The roster chain, in Go — the server's copy of the rule
// every client applies.
//
// WHY THE SERVER RUNS IT AT ALL
//
// The gateway is untrusted, and nothing here makes it an authority: a
// client verifies every link itself, against keys it pinned. What the server
// CAN do is refuse to store a link its own clients would refuse. Without this,
// a link that does not extend the chain lands at `head + 1`, every client
// rejects it, and the account's chain is stuck behind a version nobody will
// accept — no roster change can follow it. Defense in depth, never the
// authority: a hostile server is outside what it protects.
//
// ONE RULE, TWO IMPLEMENTATIONS, SHARED VECTORS
//
// This file mirrors `src/data/crypto/v2/canonical.ts`, `roster.ts`,
// `rosterWire.ts`, `credentialWire.ts` and `rosterChain.ts` line for line, and
// `rosterchain_test.go` reads the same `tests/vectors/roster-chain.json` the TS
// suite reads. The bytes, the hashes and the verdicts must be identical: a Go
// port that disagrees by one length prefix stores links no client accepts, or
// refuses links every client would.
//
// Nothing here touches the database; the reads that feed it are in
// rosterstore.go.

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
	"unicode/utf16"
	"unicode/utf8"
)

// Signing and hashing labels (phase-1b contracts). Every structure
// starts with its own label, so a signature harvested from one context can
// never be replayed as another.
const (
	//
	// The cipher suite is the field after the label of
	// every one of these that is signed (the join request signs the credential
	// wire, which carries it, and the commit is a hash of the credential hash),
	// and each label moved up one version with it — a signature over the old
	// shape can never verify as the new one.
	//
	// The credential commits to the device's delivery
	// key, so its label moved to v4; a v3 credential is refused by its label.
	LabelDeviceCredential   = "anchat-device-cred-v4"
	LabelDeviceRoster       = "anchat-device-roster-v6"
	LabelRosterAuthDevice   = "anchat-roster-auth-v5"
	LabelRosterAuthRecovery = "anchat-roster-recovery-v5"
	LabelRosterAccount      = "anchat-roster-account-v5"
	LabelDeviceKeys         = "anchat-device-keys-v2"
	LabelDeliveryKeys       = "anchat-delivery-keys-v1"
	LabelJoinRequest        = "anchat-join-request-v3"
	LabelJoinCommit         = "anchat-join-commit-v3"
	LabelJoinChallenge      = "anchat-join-challenge-v4"
	LabelJoinDeny           = "anchat-join-deny-v4"
	LabelRecoveryCancel     = "anchat-recovery-cancel-v4"
	LabelVanish             = "anchat-vanish-v4"
)

// Who authorized a roster link.
const (
	AuthGenesis  = "genesis"
	AuthDevice   = "device"
	AuthRecovery = "recovery"
)

// Byte lengths the wire forms fix (credentialWire.ts, pqxdh.ts).
const (
	ed25519PublicBytes    = 32
	ed25519SignatureBytes = 64
	x25519PublicBytes     = 32
	mlkemPublicBytes      = 1184
	deliveryKeysHashBytes = 32
	// 3: the delivery-key commitment is framed after the three keys.
	// Version 2 (no commitment) is refused by name, never read.
	credentialWireVersion        = 3
	retiredCredentialWireVersion = 2
	// Number.MAX_SAFE_INTEGER: the largest version a TS verifier can hold
	// exactly. A larger one is written differently by String() on that side.
	maxSafeInteger = 1<<53 - 1
)

// =============================================================================
// canonicalBytes
// =============================================================================

// CanonicalBytes builds the length-framed byte string every signature in v2
// covers: each field is a 4-byte big-endian length followed by its bytes, so
// no concatenation of one structure can equal another (canonical.ts).
//
// Fields are `string` (UTF-8), `[]byte` (raw) or an integer (its DECIMAL
// string — the same bytes whether the value arrived as a JSON number or as a
// database column). Any other type is a programming error and panics: a field
// silently framed as something else would sign bytes nobody intended.
func CanonicalBytes(fields ...interface{}) []byte {
	var out bytes.Buffer
	var head [4]byte
	for _, f := range fields {
		var body []byte
		switch v := f.(type) {
		case string:
			body = []byte(v)
		case []byte:
			body = v
		case int64:
			body = []byte(strconv.FormatInt(v, 10))
		case int:
			body = []byte(strconv.Itoa(v))
		default:
			panic(fmt.Sprintf("CanonicalBytes: unsupported field type %T", f))
		}
		binary.BigEndian.PutUint32(head[:], uint32(len(body)))
		out.Write(head[:])
		out.Write(body)
	}
	return out.Bytes()
}

// =============================================================================
// Credentials
// =============================================================================

// DeviceCredential — the fields `I_acct` signs for one device.
type DeviceCredential struct {
	// The primitives the three keys are for. Signed: the second field of the
	// canonical bytes.
	Suite      int64
	UserID     string
	DeviceID   string
	Ed25519Pub []byte
	X25519Pub  []byte
	MlkemPub   []byte
	// SHA-256 commitment to the device's delivery key: 32 bytes.
	// The keys travel beside the credential and are checked against it
	// (DeliveryKeysHash); it is not part of DeviceKeysHash, so a renewal that
	// rotates it leaves the device the device it was.
	DeliveryKeysHash []byte
	CreatedAt        string
	ExpiresAt        string
}

// SignedDeviceCredential is a credential together with `I_acct`'s signature.
type SignedDeviceCredential struct {
	DeviceCredential
	AccountSig []byte
}

// CanonicalDeviceCredential — the exact bytes `I_acct` signs for a device.
func CanonicalDeviceCredential(c DeviceCredential) []byte {
	return CanonicalBytes(
		LabelDeviceCredential,
		c.Suite,
		c.UserID,
		c.DeviceID,
		c.Ed25519Pub,
		c.X25519Pub,
		c.MlkemPub,
		c.DeliveryKeysHash,
		c.CreatedAt,
		c.ExpiresAt,
	)
}

// DeliveryKeysHash — the commitment a credential carries for a delivery key
// (deliveryKey.ts): SHA-256 over the label, the suite and both public halves.
// The server computes it from the keys it stores beside a credential and never
// stores it twice.
func DeliveryKeysHash(suite int64, x25519Pub, mlkemPub []byte) []byte {
	sum := sha256.Sum256(CanonicalBytes(LabelDeliveryKeys, suite, x25519Pub, mlkemPub))
	return sum[:]
}

// DeliveryKeysMatch — are these the delivery keys the credential committed to?
// Lengths first: a key of the wrong length is never hashed into a match.
func DeliveryKeysMatch(c DeviceCredential, x25519Pub, mlkemPub []byte) bool {
	if len(x25519Pub) != x25519PublicBytes || len(mlkemPub) != mlkemPublicBytes {
		return false
	}
	return ctEqual(c.DeliveryKeysHash, DeliveryKeysHash(c.Suite, x25519Pub, mlkemPub))
}

// CredentialHash — what a roster lists for a device: the hash of its canonical
// credential, so the roster commits to key material and not merely to a name.
func CredentialHash(c DeviceCredential) []byte {
	sum := sha256.Sum256(CanonicalDeviceCredential(c))
	return sum[:]
}

// DeviceKeysHash — the device's three public keys and nothing else: what stays the same across a renewal, so the safety number's
// roster commitment does not move with the credential's window.
func DeviceKeysHash(c DeviceCredential) []byte {
	sum := sha256.Sum256(CanonicalBytes(LabelDeviceKeys, c.Suite, c.Ed25519Pub, c.X25519Pub, c.MlkemPub))
	return sum[:]
}

// EncodeCredential — the wire form (credentialWire.ts): a version byte, the
// suite byte, then every field length-framed, the account signature last.
func EncodeCredential(c SignedDeviceCredential) []byte {
	framed := CanonicalBytes(
		c.UserID, c.DeviceID, c.Ed25519Pub, c.X25519Pub, c.MlkemPub,
		c.DeliveryKeysHash, c.CreatedAt, c.ExpiresAt, c.AccountSig,
	)
	return append([]byte{credentialWireVersion, byte(c.Suite)}, framed...)
}

// DecodeCredential parses the wire form strictly: the version byte, every key
// the length its algorithm defines, text that is valid UTF-8 and non-empty, no
// trailing byte. A credential that cannot be read exactly is one nothing may
// rest on.
func DecodeCredential(b []byte) (SignedDeviceCredential, error) {
	var out SignedDeviceCredential
	r := wireReader{b: b}
	version, err := r.byte()
	if err != nil {
		return out, err
	}
	if version == retiredCredentialWireVersion {
		return out, fmt.Errorf("credentialWire: version %d is retired (no delivery-key commitment)", version)
	}
	if version != credentialWireVersion {
		return out, fmt.Errorf("credentialWire: unknown version %d", version)
	}
	// Before any key: a suite this build does not know is a fact about the
	// reader (`unsupported_suite`), one that is absent an older object's (`no_suite`).
	suiteByte, err := r.byte()
	if err != nil {
		return out, err
	}
	out.Suite = int64(suiteByte)
	if err := RequireKnownSuite(out.Suite, "device credential"); err != nil {
		return out, err
	}
	if out.UserID, err = r.text("user_id"); err != nil {
		return out, err
	}
	if out.DeviceID, err = r.text("device_id"); err != nil {
		return out, err
	}
	if out.Ed25519Pub, err = r.field("ed25519_pub", ed25519PublicBytes); err != nil {
		return out, err
	}
	if out.X25519Pub, err = r.field("x25519_pub", x25519PublicBytes); err != nil {
		return out, err
	}
	if out.MlkemPub, err = r.field("mlkem_pub", mlkemPublicBytes); err != nil {
		return out, err
	}
	if out.DeliveryKeysHash, err = r.field("delivery_keys_hash", deliveryKeysHashBytes); err != nil {
		return out, err
	}
	if out.CreatedAt, err = r.time("created_at"); err != nil {
		return out, err
	}
	if out.ExpiresAt, err = r.time("expires_at"); err != nil {
		return out, err
	}
	if out.AccountSig, err = r.field("account_sig", ed25519SignatureBytes); err != nil {
		return out, err
	}
	if r.off != len(r.b) {
		return out, fmt.Errorf("credentialWire: %d trailing byte(s)", len(r.b)-r.off)
	}
	return out, nil
}

// VerifyCredentialSignature — does `I_acct` vouch for exactly these keys?
func VerifyCredentialSignature(c SignedDeviceCredential, accountPublicKey []byte) bool {
	return VerifyEd25519Strict(c.AccountSig, CanonicalDeviceCredential(c.DeviceCredential), accountPublicKey)
}

type wireReader struct {
	b   []byte
	off int
}

func (r *wireReader) byte() (byte, error) {
	if r.off >= len(r.b) {
		return 0, errors.New("credentialWire: empty")
	}
	v := r.b[r.off]
	r.off++
	return v, nil
}

// field reads one frame; `expected` < 0 accepts any length.
func (r *wireReader) field(what string, expected int) ([]byte, error) {
	if r.off+4 > len(r.b) {
		return nil, fmt.Errorf("credentialWire: truncated before %s", what)
	}
	length := int(binary.BigEndian.Uint32(r.b[r.off:]))
	r.off += 4
	if length > len(r.b)-r.off {
		return nil, fmt.Errorf("credentialWire: %s claims %d bytes, past the end", what, length)
	}
	if expected >= 0 && length != expected {
		return nil, fmt.Errorf("credentialWire: %s must be %d bytes, got %d", what, expected, length)
	}
	v := append([]byte(nil), r.b[r.off:r.off+length]...)
	r.off += length
	return v, nil
}

// time reads a text field that must be a strict time.
func (r *wireReader) time(what string) (string, error) {
	v, err := r.text(what)
	if err != nil {
		return "", err
	}
	if _, err := ParseStrictTime(v); err != nil {
		return "", fmt.Errorf("credentialWire: %s is %v", what, err)
	}
	return v, nil
}

func (r *wireReader) text(what string) (string, error) {
	v, err := r.field(what, -1)
	if err != nil {
		return "", err
	}
	// TextDecoder("utf-8", { fatal: true }) on the TS side.
	if !utf8.Valid(v) {
		return "", fmt.Errorf("credentialWire: %s is not valid UTF-8", what)
	}
	if len(v) == 0 {
		return "", fmt.Errorf("credentialWire: %s is empty", what)
	}
	return string(v), nil
}

// =============================================================================
// Roster links
// =============================================================================

// RosterEntry — one active device: its id, its credential hash, when that
// credential lapses, and the hash of its keys.
type RosterEntry struct {
	DeviceID      string
	CredHash      []byte
	CredExpiresAt string
	KeysHash      []byte
}

// EntryDescribes — does this entry describe exactly this credential?
func EntryDescribes(e RosterEntry, c DeviceCredential) bool {
	return e.DeviceID == c.DeviceID &&
		ctEqual(e.CredHash, CredentialHash(c)) &&
		e.CredExpiresAt == c.ExpiresAt &&
		ctEqual(e.KeysHash, DeviceKeysHash(c))
}

func sameEntry(a, b RosterEntry) bool {
	return ctEqual(a.CredHash, b.CredHash) && a.CredExpiresAt == b.CredExpiresAt && ctEqual(a.KeysHash, b.KeysHash)
}

// RevokedEntry — one revoked device.
type RevokedEntry struct {
	DeviceID  string
	RevokedAt string
	// ProfileAtRemoval — the account's profile as the REMOVING device verified it when this link
	// removed the device, signed. Carried
	// unchanged by every later link.
	ProfileAtRemoval ProfileAtRemoval
}

// The states of a removal's profile commitment.
const (
	// ProfileVerified: the removing device opened the stored `full` blob through the reader
	// rule: its epoch, version, and the digest of the stored PAIR (SHA-256(canonical("anchat-profile-pair-v1", SHA-256(full), SHA-256(card))), so a reader
	// that opens only the card judges it too). The server never computes or compares it.
	ProfileVerified = "verified"
	// ProfileNone: the account had published no profile at the removal.
	ProfileNone = "none"
	// ProfileUnverified: a recovery's removal — the recovering device reads nothing while it is
	// pending, so it commits to nothing it could not verify (the residual).
	ProfileUnverified = "unverified"
)

// ProfileAtRemoval is a removal's profile commitment. Epoch, Version and Digest only for verified.
type ProfileAtRemoval struct {
	State   string
	Epoch   int64
	Version int64
	Digest  []byte
}

// Equal — the same commitment (a carried entry may not change it).
func (p ProfileAtRemoval) Equal(o ProfileAtRemoval) bool {
	return p.State == o.State && p.Epoch == o.Epoch && p.Version == o.Version && bytes.Equal(p.Digest, o.Digest)
}

// RosterAuthorization — who authorized a link. `DeviceID` and `Credential`
// are empty for recovery.
type RosterAuthorization struct {
	Kind       string
	DeviceID   string
	Credential DeviceCredential
}

// RosterLink — one signed roster link, as the chain rule reads it.
type RosterLink struct {
	// The suite of the link and of every object it authorizes: the second
	// signed field of the base form.
	Suite          int64
	UserID         string
	RosterVersion  int64
	PrevRosterHash []byte
	RecoveryPub    []byte
	// When the link was signed, in server time.
	IssuedAt string
	// The account's primary device: exactly one, listed in this link.
	PrimaryDeviceID string
	Authorization   RosterAuthorization
	// The co-signer's renewed credential; nil when the link renews nothing.
	RenewedCredential *DeviceCredential
	Devices           []RosterEntry
	Revoked           []RevokedEntry
	ExpiresAt         string
	Cosig             []byte
	AccountSig        []byte
}

// Entry is the entry this link lists for an active device.
func (l RosterLink) Entry(deviceID string) (RosterEntry, bool) {
	for _, d := range l.Devices {
		if d.DeviceID == deviceID {
			return d, true
		}
	}
	return RosterEntry{}, false
}

// HasDevice reports whether `deviceID` is active in this link.
func (l RosterLink) HasDevice(deviceID string) bool {
	_, ok := l.DeviceHash(deviceID)
	return ok
}

// DeviceHash is the credential hash this link lists for an active device.
func (l RosterLink) DeviceHash(deviceID string) ([]byte, bool) {
	for _, d := range l.Devices {
		if d.DeviceID == deviceID {
			return d.CredHash, true
		}
	}
	return nil, false
}

// GenesisPrevHash is the previous-link hash of a genesis: 32 zero bytes.
var GenesisPrevHash = make([]byte, 32)

// CanonicalRosterBase — the base form B: the bytes every roster
// signature covers. Both sets SORTED by device id — by UTF-16 code unit, as
// JavaScript's `<` compares strings, so an id outside the BMP sorts the same
// on both sides — and COUNT-FRAMED.
func CanonicalRosterBase(l RosterLink) []byte {
	devices := append([]RosterEntry(nil), l.Devices...)
	sort.SliceStable(devices, func(i, j int) bool { return jsLess(devices[i].DeviceID, devices[j].DeviceID) })
	revoked := append([]RevokedEntry(nil), l.Revoked...)
	sort.SliceStable(revoked, func(i, j int) bool { return jsLess(revoked[i].DeviceID, revoked[j].DeviceID) })

	authDeviceID := ""
	authCredential := []byte{}
	if l.Authorization.Kind != AuthRecovery {
		authDeviceID = l.Authorization.DeviceID
		authCredential = CanonicalDeviceCredential(l.Authorization.Credential)
	}
	renewed := []byte{}
	if l.RenewedCredential != nil {
		renewed = CanonicalDeviceCredential(*l.RenewedCredential)
	}

	fields := []interface{}{
		LabelDeviceRoster,
		l.Suite,
		l.UserID,
		l.RosterVersion,
		l.PrevRosterHash,
		l.RecoveryPub,
		l.IssuedAt,
		l.PrimaryDeviceID,
		l.Authorization.Kind,
		authDeviceID,
		authCredential,
		renewed,
		len(devices),
	}
	for _, d := range devices {
		fields = append(fields, d.DeviceID, d.CredHash, d.CredExpiresAt, d.KeysHash)
	}
	fields = append(fields, len(revoked))
	for _, r := range revoked {
		digest := r.ProfileAtRemoval.Digest
		if digest == nil {
			digest = []byte{}
		}
		fields = append(fields, r.DeviceID, r.RevokedAt, r.ProfileAtRemoval.State,
			r.ProfileAtRemoval.Epoch, r.ProfileAtRemoval.Version, digest)
	}
	fields = append(fields, l.ExpiresAt)
	return CanonicalBytes(fields...)
}

// CosignedBytes — what the co-signer (a device's I_dev, or R) signs.
func CosignedBytes(l RosterLink) []byte {
	label := LabelRosterAuthDevice
	if l.Authorization.Kind == AuthRecovery {
		label = LabelRosterAuthRecovery
	}
	return CanonicalBytes(label, CanonicalRosterBase(l))
}

// AccountSignedBytes — what `I_acct` signs: the base form and the co-signature.
func AccountSignedBytes(l RosterLink, cosig []byte) []byte {
	return CanonicalBytes(LabelRosterAccount, CanonicalRosterBase(l), cosig)
}

// RosterLinkHash — H(link), what the next link's `prev_roster_hash` must be.
func RosterLinkHash(l RosterLink) []byte {
	sum := sha256.Sum256(CanonicalBytes(CanonicalRosterBase(l), l.Cosig, l.AccountSig))
	return sum[:]
}

// jsLess is JavaScript's `a < b` for strings: code-unit order over UTF-16.
func jsLess(a, b string) bool {
	ua, ub := utf16.Encode([]rune(a)), utf16.Encode([]rune(b))
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

// =============================================================================
// The blob (rosterWire.ts)
// =============================================================================

// Exact keys. `encoding/json` matches struct fields
// CASE-INSENSITIVELY, so `{"User_Id": …}` or `{"REVOKED": …}` would have been
// read as the field the client never wrote — and the TS parser, reading exact
// keys, would see a different roster in the same bytes. Every object is read
// as a map of exact keys instead, and a key the wire form does not define is
// refused: a blob is what `serializeRosterBlob` writes, and nothing else.
var (
	rosterKeys           = []string{"format", "suite", "user_id", "roster_version", "prev_roster_hash", "recovery_pub", "issued_at", "primary_device_id", "authorization", "renewed_credential", "devices", "revoked", "expires_at"}
	credentialKeys       = []string{"suite", "user_id", "device_id", "ed25519_pub", "x25519_pub", "mlkem_pub", "delivery_keys_hash", "created_at", "expires_at"}
	deviceAuthKeys       = []string{"kind", "device_id", "credential"}
	recoveryAuthKeys     = []string{"kind"}
	rosterEntryKeys      = []string{"device_id", "cred_hash", "cred_expires_at", "keys_hash"}
	rosterRevokedKeys    = []string{"device_id", "revoked_at", "profile_at_removal"}
	profileVerifiedKeys  = []string{"state", "epoch", "version", "digest"}
	profileStateOnlyKeys = []string{"state"}
	errBlobNotAnObject   = errors.New("parseRosterBlob: blob is not a valid roster object")
	errRosterVersionType = errors.New("parseRosterBlob: roster_version must be a positive integer")
)

// exactObject reads a JSON object as its exact keys, refusing any key not in
// `allowed`. ok is false when the value is not an object at all (the caller
// words that refusal).
func exactObject(raw json.RawMessage, what string, allowed []string) (map[string]json.RawMessage, bool, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, false, nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &m); err != nil {
		return nil, false, fmt.Errorf("parseRosterBlob: %s: %v", what, err)
	}
	for k := range m {
		known := false
		for _, a := range allowed {
			if k == a {
				known = true
				break
			}
		}
		if !known {
			return nil, true, fmt.Errorf("parseRosterBlob: %s has an unknown key %q", what, k)
		}
	}
	return m, true, nil
}

// parseProfileAtRemoval reads a removal's profile commitment, exactly keyed by its state.
func parseProfileAtRemoval(raw json.RawMessage, what string) (ProfileAtRemoval, error) {
	var head struct {
		State string `json:"state"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &head) != nil {
		return ProfileAtRemoval{}, fmt.Errorf("parseRosterBlob: %s must be an object", what)
	}
	switch head.State {
	case ProfileNone, ProfileUnverified:
		if _, _, err := exactObject(raw, what, profileStateOnlyKeys); err != nil {
			return ProfileAtRemoval{}, err
		}
		return ProfileAtRemoval{State: head.State}, nil
	case ProfileVerified:
		m, _, err := exactObject(raw, what, profileVerifiedKeys)
		if err != nil {
			return ProfileAtRemoval{}, err
		}
		var epoch, version float64
		if json.Unmarshal(m["epoch"], &epoch) != nil || epoch != math.Trunc(epoch) || epoch < 1 || epoch > maxSafeInteger {
			return ProfileAtRemoval{}, fmt.Errorf("parseRosterBlob: %s.epoch must be a positive integer", what)
		}
		if json.Unmarshal(m["version"], &version) != nil || version != math.Trunc(version) || version < 1 || version > maxSafeInteger {
			return ProfileAtRemoval{}, fmt.Errorf("parseRosterBlob: %s.version must be a positive integer", what)
		}
		digest, err := jsonBytes(m["digest"], what+".digest", 32)
		if err != nil {
			return ProfileAtRemoval{}, err
		}
		return ProfileAtRemoval{State: ProfileVerified, Epoch: int64(epoch), Version: int64(version), Digest: digest}, nil
	}
	return ProfileAtRemoval{}, fmt.Errorf("parseRosterBlob: %s has an unknown state", what)
}

// exactArray reads a JSON array of objects, each with exactly-keyed fields.
func exactArray(raw json.RawMessage, what string, allowed []string) ([]map[string]json.RawMessage, error) {
	var items []json.RawMessage
	if err := json.Unmarshal(raw, &items); err != nil {
		return nil, fmt.Errorf("parseRosterBlob: %s: %v", what, err)
	}
	out := make([]map[string]json.RawMessage, 0, len(items))
	for i, item := range items {
		obj, isObject, err := exactObject(item, fmt.Sprintf("%s[%d]", what, i), allowed)
		if err != nil {
			return nil, err
		}
		if !isObject {
			return nil, fmt.Errorf("parseRosterBlob: %s[%d] must be an object", what, i)
		}
		out = append(out, obj)
	}
	return out, nil
}

// jsonString reads a field that must be a non-empty JSON string. Missing,
// null, a number, an empty string: all refused, as the TS side's
// `typeof v !== "string" || v === ""` refuses them.
// IsDeviceID — 1–64 of [A-Za-z0-9-], as every honest device mints one
// ("ios-" + 32 hex). The same alphabet the TS parser holds (`requireDeviceId`):
// a free-form id decodes differently in the two (a lone surrogate is kept by
// JS and turned into U+FFFD here), and two readers of one link would disagree
// on which ids are the same.
func IsDeviceID(id string) bool {
	if len(id) < 1 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !(c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-') {
			return false
		}
	}
	return true
}

// jsonDeviceID — a JSON string that is a device id (IsDeviceID).
func jsonDeviceID(raw json.RawMessage, what string) (string, error) {
	id, err := jsonString(raw, what)
	if err != nil {
		return "", err
	}
	if !IsDeviceID(id) {
		return "", fmt.Errorf("parseRosterBlob: %s is not a device id", what)
	}
	return id, nil
}

func jsonString(raw json.RawMessage, what string) (string, error) {
	var v string
	if len(raw) == 0 || json.Unmarshal(raw, &v) != nil {
		return "", fmt.Errorf("parseRosterBlob: %s must be a non-empty string", what)
	}
	return requireString(v, what)
}

// jsonTime reads a field that must be a strict time.
func jsonTime(raw json.RawMessage, what string) (string, error) {
	v, err := jsonString(raw, what)
	if err != nil {
		return "", err
	}
	if _, err := ParseStrictTime(v); err != nil {
		return "", fmt.Errorf("parseRosterBlob: %s is %v", what, err)
	}
	return v, nil
}

func jsonBytes(raw json.RawMessage, what string, length int) ([]byte, error) {
	v, err := jsonString(raw, what)
	if err != nil {
		return nil, err
	}
	return requireBytes(v, what, length)
}

// ParseRosterBlob parses a stored or served link, with its two signatures.
// Anything malformed is an error — including any roster that is not v5, and
// any time not in the one spelling: no build reads another form.
func ParseRosterBlob(blob, accountSigB64, cosigB64 string) (RosterLink, error) {
	out, err := parseRosterFields(blob)
	if err != nil {
		return out, err
	}
	if out.AccountSig, err = requireBytes(accountSigB64, "account_sig", ed25519SignatureBytes); err != nil {
		return out, err
	}
	if out.Cosig, err = requireBytes(cosigB64, "cosig", ed25519SignatureBytes); err != nil {
		return out, err
	}
	return out, nil
}

// parseRosterFields — the blob alone, without the signatures beside it.
func parseRosterFields(blob string) (RosterLink, error) {
	var out RosterLink
	w, isObject, err := exactObject(json.RawMessage(blob), "blob", rosterKeys)
	if err != nil {
		return out, err
	}
	if !isObject {
		return out, errBlobNotAnObject
	}
	var format string
	if json.Unmarshal(w["format"], &format) != nil || format != "v6" {
		return out, errors.New("parseRosterBlob: not a v6 roster")
	}
	var v float64
	if len(w["roster_version"]) == 0 || json.Unmarshal(w["roster_version"], &v) != nil {
		return out, errRosterVersionType
	}
	if v != math.Trunc(v) || v < 1 || v > maxSafeInteger {
		return out, errRosterVersionType
	}
	if !isJSONArray(w["devices"]) || !isJSONArray(w["revoked"]) {
		return out, errors.New("parseRosterBlob: devices and revoked must be arrays")
	}

	// The suite before anything else of the content: unknown or absent is a
	// suite fact, never a malformed blob (`*SuiteError`).
	if out.Suite, err = jsonSuite(w["suite"], "roster link"); err != nil {
		return out, err
	}
	if out.UserID, err = jsonString(w["user_id"], "user_id"); err != nil {
		return out, err
	}
	out.RosterVersion = int64(v)
	if out.PrevRosterHash, err = jsonBytes(w["prev_roster_hash"], "prev_roster_hash", 32); err != nil {
		return out, err
	}
	if out.RecoveryPub, err = jsonBytes(w["recovery_pub"], "recovery_pub", 32); err != nil {
		return out, err
	}
	if out.IssuedAt, err = jsonTime(w["issued_at"], "issued_at"); err != nil {
		return out, err
	}
	// "" only on a roster that lists no device; the chain rule holds it to that.
	// A JSON string, and only one: `json.Unmarshal` of `null` into a string
	// succeeds and leaves "", which every client parser refuses — a blob the
	// server would store and no device could read.
	primaryRaw := bytes.TrimSpace(w["primary_device_id"])
	if len(primaryRaw) == 0 || primaryRaw[0] != '"' || json.Unmarshal(primaryRaw, &out.PrimaryDeviceID) != nil {
		return out, errors.New("parseRosterBlob: primary_device_id must be a string")
	}
	if out.PrimaryDeviceID != "" && !IsDeviceID(out.PrimaryDeviceID) {
		return out, errors.New("parseRosterBlob: primary_device_id is not a device id")
	}
	if out.Authorization, err = authorizationFromWire(w["authorization"]); err != nil {
		return out, err
	}
	// The key must be present: null when nothing is renewed, an object when
	// something is. A missing key is a blob `serializeRosterBlob` never writes.
	renewedRaw, present := w["renewed_credential"]
	if !present {
		return out, errors.New("parseRosterBlob: renewed_credential missing")
	}
	if !bytes.Equal(bytes.TrimSpace(renewedRaw), []byte("null")) {
		renewed, err := credentialFromWire(renewedRaw, "renewed_credential")
		if err != nil {
			return out, err
		}
		out.RenewedCredential = &renewed
	}

	devices, err := exactArray(w["devices"], "devices", rosterEntryKeys)
	if err != nil {
		return out, err
	}
	for i, d := range devices {
		id, err := jsonDeviceID(d["device_id"], fmt.Sprintf("devices[%d].device_id", i))
		if err != nil {
			return out, err
		}
		hash, err := jsonBytes(d["cred_hash"], fmt.Sprintf("devices[%d].cred_hash", i), 32)
		if err != nil {
			return out, err
		}
		until, err := jsonTime(d["cred_expires_at"], fmt.Sprintf("devices[%d].cred_expires_at", i))
		if err != nil {
			return out, err
		}
		keys, err := jsonBytes(d["keys_hash"], fmt.Sprintf("devices[%d].keys_hash", i), 32)
		if err != nil {
			return out, err
		}
		out.Devices = append(out.Devices, RosterEntry{DeviceID: id, CredHash: hash, CredExpiresAt: until, KeysHash: keys})
	}

	revoked, err := exactArray(w["revoked"], "revoked", rosterRevokedKeys)
	if err != nil {
		return out, err
	}
	for i, r := range revoked {
		id, err := jsonDeviceID(r["device_id"], fmt.Sprintf("revoked[%d].device_id", i))
		if err != nil {
			return out, err
		}
		at, err := jsonTime(r["revoked_at"], fmt.Sprintf("revoked[%d].revoked_at", i))
		if err != nil {
			return out, err
		}
		pr, err := parseProfileAtRemoval(r["profile_at_removal"], fmt.Sprintf("revoked[%d].profile_at_removal", i))
		if err != nil {
			return out, err
		}
		out.Revoked = append(out.Revoked, RevokedEntry{DeviceID: id, RevokedAt: at, ProfileAtRemoval: pr})
	}

	if out.ExpiresAt, err = jsonTime(w["expires_at"], "expires_at"); err != nil {
		return out, err
	}
	return out, nil
}

// RevokedEntriesFromBlob reads a stored link's revoked entries — what a server
// needs from every OLDER link to know which ids may never return, and when
// each was revoked. The blob is the server's own stored row, already verified
// when it was accepted; it is read with the same exact-key parser all the
// same, so no reader of a blob ever sees a different roster than another.
func RevokedEntriesFromBlob(blob string) ([]RevokedEntry, error) {
	link, err := parseRosterFields(blob)
	if err != nil {
		return nil, fmt.Errorf("stored roster unreadable: %v", err)
	}
	return link.Revoked, nil
}

func isJSONArray(raw json.RawMessage) bool {
	trimmed := bytes.TrimLeft(raw, " \t\r\n")
	return len(trimmed) > 0 && trimmed[0] == '['
}

func requireString(v, what string) (string, error) {
	if v == "" {
		return "", fmt.Errorf("parseRosterBlob: %s must be a non-empty string", what)
	}
	return v, nil
}

// requireBytes decodes standard base64; `length` < 0 accepts any length.
func requireBytes(v, what string, length int) ([]byte, error) {
	if _, err := requireString(v, what); err != nil {
		return nil, err
	}
	b, err := base64.StdEncoding.DecodeString(v)
	if err != nil {
		return nil, fmt.Errorf("parseRosterBlob: %s is not base64", what)
	}
	if length >= 0 && len(b) != length {
		return nil, fmt.Errorf("parseRosterBlob: %s must be %d bytes, got %d", what, length, len(b))
	}
	return b, nil
}

func authorizationFromWire(raw json.RawMessage) (RosterAuthorization, error) {
	// Read the kind first: which other keys are allowed depends on it.
	probe, isObject, err := exactObject(raw, "authorization", deviceAuthKeys)
	if !isObject && err == nil {
		return RosterAuthorization{}, errors.New("parseRosterBlob: authorization missing")
	}
	if err != nil {
		return RosterAuthorization{}, err
	}
	var kind string
	if len(probe["kind"]) > 0 {
		if err := json.Unmarshal(probe["kind"], &kind); err != nil {
			return RosterAuthorization{}, fmt.Errorf("parseRosterBlob: authorization.kind: %v", err)
		}
	}
	switch kind {
	case AuthRecovery:
		if _, _, err := exactObject(raw, "authorization", recoveryAuthKeys); err != nil {
			return RosterAuthorization{}, err
		}
		return RosterAuthorization{Kind: AuthRecovery}, nil
	case AuthGenesis, AuthDevice:
		id, err := jsonDeviceID(probe["device_id"], "authorization.device_id")
		if err != nil {
			return RosterAuthorization{}, err
		}
		cred, err := credentialFromWire(probe["credential"], "authorization.credential")
		if err != nil {
			return RosterAuthorization{}, err
		}
		return RosterAuthorization{Kind: kind, DeviceID: id, Credential: cred}, nil
	}
	return RosterAuthorization{}, fmt.Errorf("parseRosterBlob: unknown authorization kind %q", kind)
}

func credentialFromWire(raw json.RawMessage, what string) (DeviceCredential, error) {
	var out DeviceCredential
	c, isObject, err := exactObject(raw, what, credentialKeys)
	if err != nil {
		return out, err
	}
	if !isObject {
		return out, fmt.Errorf("parseRosterBlob: %s missing", what)
	}
	if out.Suite, err = jsonSuite(c["suite"], what); err != nil {
		return out, err
	}
	if out.UserID, err = jsonString(c["user_id"], what+".user_id"); err != nil {
		return out, err
	}
	if out.DeviceID, err = jsonDeviceID(c["device_id"], what+".device_id"); err != nil {
		return out, err
	}
	if out.Ed25519Pub, err = jsonBytes(c["ed25519_pub"], what+".ed25519_pub", ed25519PublicBytes); err != nil {
		return out, err
	}
	if out.X25519Pub, err = jsonBytes(c["x25519_pub"], what+".x25519_pub", -1); err != nil {
		return out, err
	}
	if out.MlkemPub, err = jsonBytes(c["mlkem_pub"], what+".mlkem_pub", -1); err != nil {
		return out, err
	}
	if out.DeliveryKeysHash, err = jsonBytes(c["delivery_keys_hash"], what+".delivery_keys_hash", deliveryKeysHashBytes); err != nil {
		return out, err
	}
	if out.CreatedAt, err = jsonTime(c["created_at"], what+".created_at"); err != nil {
		return out, err
	}
	if out.ExpiresAt, err = jsonTime(c["expires_at"], what+".expires_at"); err != nil {
		return out, err
	}
	return out, nil
}

// =============================================================================
// Strict Ed25519 (ed25519Strict.ts)
// =============================================================================

// VerifyEd25519Strict verifies RFC 8032 strictly, matching noble's
// `zip215: false` on the client:
//
//   - S must be reduced below the group order — Go's `crypto/ed25519` refuses
//     a non-canonical S itself;
//   - R must be canonical — Go compares R's bytes against the canonical
//     encoding it recomputes, so any other encoding fails;
//   - A must be canonical (y < p) and NOT of small order. Go's point decoder
//     accepts non-canonical encodings and small-order keys, so both are
//     refused here before it is asked.
//
// Why it matters: H(link) covers the signatures, so a second valid encoding
// of the same signature would be a second link at the same version — a fork
// that is not one.
//
// One difference remains, stated rather than hidden: noble checks the
// cofactored equation and Go the cofactorless one. They agree on every
// signature an honest signer produces; they can disagree only on a signature
// crafted around a mixed-order point, which needs the signing key.
func VerifyEd25519Strict(signature, message, publicKey []byte) bool {
	if len(signature) != ed25519SignatureBytes || len(publicKey) != ed25519PublicBytes {
		return false
	}
	if !canonicalPointEncoding(publicKey) || smallOrderEncoding(publicKey) {
		return false
	}
	return ed25519.Verify(ed25519.PublicKey(publicKey), message, signature)
}

// canonicalPointEncoding: y (the low 255 bits, little-endian) is below
// p = 2^255 - 19. Only y ∈ [p, 2^255) fails, which is 19 values whose top 254
// bits are all set.
func canonicalPointEncoding(enc []byte) bool {
	if enc[31]&0x7f != 0x7f {
		return true
	}
	for i := 30; i >= 1; i-- {
		if enc[i] != 0xff {
			return true
		}
	}
	return enc[0] < 0xed
}

// The y-coordinates of the eight points of order dividing 8, little-endian
// with the sign bit clear (libsodium's blocklist, restricted to canonical
// encodings). Every small-order point has one of these five y values; the
// sign bit picks between ±x. Cross-checked against noble's `isSmallOrder` in
// rosterchain_test.go.
var smallOrderY = [][32]byte{
	// y = 0: order 4 (x = ±sqrt(-1)).
	{},
	// y = 1: the identity, and (x=0, sign set), which is not a valid encoding.
	{0x01},
	// y = p - 1: order 2.
	{0xec, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
		0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f},
	// The two y values of the order-8 points.
	{0x26, 0xe8, 0x95, 0x8f, 0xc2, 0xb2, 0x27, 0xb0, 0x45, 0xc3, 0xf4, 0x89, 0xf2, 0xef, 0x98, 0xf0,
		0xd5, 0xdf, 0xac, 0x05, 0xd3, 0xc6, 0x33, 0x39, 0xb1, 0x38, 0x02, 0x88, 0x6d, 0x53, 0xfc, 0x05},
	{0xc7, 0x17, 0x6a, 0x70, 0x3d, 0x4d, 0xd8, 0x4f, 0xba, 0x3c, 0x0b, 0x76, 0x0d, 0x10, 0x67, 0x0f,
		0x2a, 0x20, 0x53, 0xfa, 0x2c, 0x39, 0xcc, 0xc6, 0x4e, 0xc7, 0xfd, 0x77, 0x92, 0xac, 0x03, 0x7a},
}

func smallOrderEncoding(enc []byte) bool {
	var y [32]byte
	copy(y[:], enc)
	y[31] &= 0x7f
	for _, s := range smallOrderY {
		if y == s {
			return true
		}
	}
	return false
}

// =============================================================================
// The chain rule (rosterChain.ts)
// =============================================================================

// Refusal reasons — the same strings as `LinkRefusal` on the client, so a
// refusal reads the same in a server log and a device log.
const (
	RefuseWrongAccount               = "wrong-account"
	RefuseBadAccountSignature        = "bad-account-signature"
	RefuseBadCosignature             = "bad-cosignature"
	RefuseVersionGap                 = "version-gap"
	RefusePrevHashMismatch           = "prev-hash-mismatch"
	RefuseRecoveryKeyChanged         = "recovery-key-changed"
	RefuseCosignerNotActive          = "cosigner-not-active"
	RefuseCosignerCredentialMismatch = "cosigner-credential-mismatch"
	RefuseDeviceInBothSets           = "device-in-both-sets"
	// The same device id twice in `devices`, or twice in `revoked`.
	// `HasDevice` answers from the first entry, so two
	// entries for one id — under two credential hashes — would let two
	// readers of the same link disagree on which key the id holds.
	RefuseDuplicateDevice = "duplicate-device"
	// More active devices than an account may hold (WireMaxDevicesPerAccount,
	// wireSizes.json). The set a link lists is the account's ACTIVE devices —
	// a revoked device is in `revoked`, not here, so it frees its slot. Every
	// fan-out is bounded by it (a message carries at most twice as many
	// envelopes), and the writers answer it as DEVICE_LIMIT (AckChainStep).
	RefuseDeviceLimit              = "device-limit"
	RefuseRevokedDeviceReturned    = "revoked-device-returned"
	RefuseDroppedWithoutRevocation = "dropped-without-revocation"
	// A device the link revokes that N did not list: a revocation
	// is of a device of the account, and a revoked id's key mailbox is emptied
	// by that id — another account's id would empty another account's.
	RefuseRevokedNotListed = "revoked-not-listed"
	// A revocation dated otherwise than the link that makes it, or a carried
	// one re-dated: the date tells a removal from a prune for disuse, so it is
	// the link's own issued_at and never moves.
	RefuseRevocationTimeMismatch = "revocation-time-mismatch"
	// A carried revoked entry whose profile version at removal changed.
	RefuseRemovalProfileVersionChanged = "removal-profile-version-changed"
	// A new removal whose commitment its signer could not have made: a device's "unverified",
	// or a recovery's anything else.
	RefuseRemovalProfileCommitment = "removal-profile-commitment"
	// A device active in the previous link listed under a different
	// credential hash, in a link that is not its own renewal.
	RefuseCredentialReplaced  = "credential-replaced"
	RefuseGenesisMalformed    = "genesis-malformed"
	RefuseGenesisAfterGenesis = "genesis-after-genesis"
	RefuseRootSubstituted     = "root-substituted"
	// A recovery link on a chain whose genesis committed to no recovery key.
	RefuseNoRecoveryKey = "no-recovery-key"

	// Time, renewal and primary — the same strings as the client's `LinkRefusal`.
	RefuseTimeMalformed                  = "time-malformed"
	RefuseIssuedBeforePrevious           = "issued-before-previous"
	RefuseRosterWindowInvalid            = "roster-window-invalid"
	RefuseLapsedDeviceListed             = "lapsed-device-listed"
	RefuseCredentialWindowTooLong        = "credential-window-too-long"
	RefuseCosignerExpired                = "cosigner-expired"
	RefuseReviveMalformed                = "revive-malformed"
	RefuseRenewalMalformed               = "renewal-malformed"
	RefuseRenewalDeliveryKeyReused       = "renewal-delivery-key-reused"
	RefusePrimaryNotListed               = "primary-not-listed"
	RefusePrimaryChangedWithoutAuthority = "primary-changed-without-authority"
	RefusePrimaryTransferMalformed       = "primary-transfer-malformed"
)

// Step kinds — four different facts and an acceptance, each with its own name.
const (
	StepExtended     = "extended"
	StepUnchanged    = "unchanged"
	StepRolledBack   = "rolled-back"
	StepEquivocation = "equivocation"
	StepRefused      = "refused"
)

// ChainHead — what a verifier keeps about an account's chain: enough to judge
// the next link.
type ChainHead struct {
	Roster   RosterLink
	Hash     []byte
	RootHash []byte
	// Every device id any accepted link has ever listed as revoked. The latest
	// roster alone forgets an id once "clear revoked entry" removes it, and a
	// revoked id must never be active again.
	RevokedEver map[string]bool
}

// ChainStep — the verdict on one link.
type ChainStep struct {
	Kind string
	// Refused: why, and at which version. Equivocation: the version.
	Reason  string
	Version int64
	// Rolled back: what we hold, and what was served.
	HeadVersion   int64
	ServedVersion int64
	// Extended: the new head.
	Head *ChainHead
}

func refused(reason string, version int64) ChainStep {
	return ChainStep{Kind: StepRefused, Reason: reason, Version: version}
}

// AcceptGenesis accepts an account's genesis on first sight — or, when a root
// is already pinned, only if it IS that root.
func AcceptGenesis(genesis RosterLink, userID string, accountPublicKey, pinnedRootHash []byte) ChainStep {
	version := genesis.RosterVersion
	if genesis.UserID != userID {
		return refused(RefuseWrongAccount, version)
	}
	auth := genesis.Authorization
	if auth.Kind != AuthGenesis {
		return refused(RefuseGenesisMalformed, version)
	}
	if version != 1 ||
		len(genesis.Revoked) != 0 ||
		len(genesis.Devices) != 1 ||
		genesis.Devices[0].DeviceID != auth.DeviceID ||
		genesis.PrimaryDeviceID != auth.DeviceID ||
		genesis.RenewedCredential != nil ||
		auth.Credential.DeviceID != auth.DeviceID ||
		auth.Credential.UserID != userID ||
		!ctEqual(genesis.PrevRosterHash, GenesisPrevHash) ||
		len(genesis.RecoveryPub) != 32 {
		return refused(RefuseGenesisMalformed, version)
	}
	if !EntryDescribes(genesis.Devices[0], auth.Credential) {
		return refused(RefuseCosignerCredentialMismatch, version)
	}
	times, ok := linkTimesOf(genesis)
	if !ok {
		return refused(RefuseTimeMalformed, version)
	}
	if reason := windowRefusal(genesis, times); reason != "" {
		return refused(reason, version)
	}
	if !VerifyEd25519Strict(genesis.Cosig, CosignedBytes(genesis), auth.Credential.Ed25519Pub) {
		return refused(RefuseBadCosignature, version)
	}
	if !VerifyEd25519Strict(genesis.AccountSig, AccountSignedBytes(genesis, genesis.Cosig), accountPublicKey) {
		return refused(RefuseBadAccountSignature, version)
	}
	hash := RosterLinkHash(genesis)
	if pinnedRootHash != nil && !ctEqual(hash, pinnedRootHash) {
		return refused(RefuseRootSubstituted, version)
	}
	return ChainStep{
		Kind: StepExtended,
		Head: &ChainHead{Roster: genesis, Hash: hash, RootHash: hash, RevokedEver: map[string]bool{}},
	}
}

// linkTimes — a link's times in milliseconds.
type linkTimes struct {
	issuedAt      int64
	expiresAt     int64
	credExpiresAt map[string]int64
}

func linkTimesOf(l RosterLink) (linkTimes, bool) {
	var t linkTimes
	var err error
	if t.issuedAt, err = ParseStrictTime(l.IssuedAt); err != nil {
		return t, false
	}
	if t.expiresAt, err = ParseStrictTime(l.ExpiresAt); err != nil {
		return t, false
	}
	t.credExpiresAt = make(map[string]int64, len(l.Devices))
	for _, d := range l.Devices {
		until, err := ParseStrictTime(d.CredExpiresAt)
		if err != nil {
			return t, false
		}
		t.credExpiresAt[d.DeviceID] = until
	}
	for _, r := range l.Revoked {
		if _, err := ParseStrictTime(r.RevokedAt); err != nil {
			return t, false
		}
	}
	if l.Authorization.Kind != AuthRecovery {
		if _, err := ParseStrictTime(l.Authorization.Credential.CreatedAt); err != nil {
			return t, false
		}
		if _, err := ParseStrictTime(l.Authorization.Credential.ExpiresAt); err != nil {
			return t, false
		}
	}
	if r := l.RenewedCredential; r != nil {
		if _, err := ParseStrictTime(r.CreatedAt); err != nil {
			return t, false
		}
		if _, err := ParseStrictTime(r.ExpiresAt); err != nil {
			return t, false
		}
	}
	return t, true
}

// windowRefusal — the windows every link keeps: its own inside the
// roster bound; every listed device valid at issued_at; no listed credential
// reaching past what a credential minted now could.
func windowRefusal(l RosterLink, t linkTimes) string {
	if !(t.expiresAt > t.issuedAt && t.expiresAt <= t.issuedAt+RosterTTLMs) {
		return RefuseRosterWindowInvalid
	}
	for _, d := range l.Devices {
		until := t.credExpiresAt[d.DeviceID]
		if until > t.issuedAt+CredentialTTLMs+CredentialWindowSkewMs {
			return RefuseCredentialWindowTooLong
		}
		if until <= t.issuedAt {
			return RefuseLapsedDeviceListed
		}
	}
	return ""
}

// mustTime parses a time linkTimesOf has already accepted.
func mustTime(v string) int64 {
	ms, err := ParseStrictTime(v)
	if err != nil {
		panic("mustTime: " + v + " was accepted by linkTimesOf and does not parse")
	}
	return ms
}

// PrimarySuccessor — who takes the role when the primary removes itself: the
// listed device with the latest cred_expires_at, the lowest id between equals
// (JavaScript's string order, as everywhere ids are compared).
func PrimarySuccessor(devices []RosterEntry) string {
	best := ""
	var bestUntil int64
	for i, d := range devices {
		until, err := ParseStrictTime(d.CredExpiresAt)
		if err != nil {
			continue
		}
		if i == 0 || best == "" || until > bestUntil || (until == bestUntil && jsLess(d.DeviceID, best)) {
			best, bestUntil = d.DeviceID, until
		}
	}
	return best
}

// ExtendChain — does `next` extend the chain at `head`? The rule, in full.
//
// The version is judged FIRST, because a rolled-back or repeated link carries
// genuinely valid signatures. Then, in this order, which the TS rule
// (`extendChain`) keeps step for step: the signatures, the membership, the
// times, the renewal, the windows, the co-signer's authority, the primary.
func ExtendChain(head *ChainHead, next RosterLink, accountPublicKey []byte) ChainStep {
	current := head.Roster
	version := next.RosterVersion
	if step, decided := positionStep(head, next); decided {
		return step
	}
	if reason := signatureRefusal(current, next, accountPublicKey); reason != "" {
		return refused(reason, version)
	}
	if reason := membershipRefusal(head, next); reason != "" {
		return refused(reason, version)
	}

	// ---- time ----
	times, ok := linkTimesOf(next)
	if !ok {
		return refused(RefuseTimeMalformed, version)
	}
	prevIssued, err := ParseStrictTime(current.IssuedAt)
	if err != nil {
		return refused(RefuseTimeMalformed, version)
	}
	issued := times.issuedAt
	if issued < prevIssued {
		return refused(RefuseIssuedBeforePrevious, version)
	}

	cosignerValid, authority := authorityAt(current, next, issued)
	for _, reason := range []func() string{
		func() string { return renewalRefusal(current, next, issued) },
		func() string { return windowRefusal(next, times) },
		func() string { return authority },
		func() string { return primaryRefusal(current, next, issued, cosignerValid) },
	} {
		if r := reason(); r != "" {
			return refused(r, version)
		}
	}

	revokedEver := make(map[string]bool, len(head.RevokedEver)+len(next.Revoked))
	for id := range head.RevokedEver {
		revokedEver[id] = true
	}
	for _, r := range next.Revoked {
		revokedEver[r.DeviceID] = true
	}
	return ChainStep{
		Kind: StepExtended,
		Head: &ChainHead{Roster: next, Hash: RosterLinkHash(next), RootHash: head.RootHash, RevokedEver: revokedEver},
	}
}

// positionStep — where `next` stands against the head: another account's,
// older, the same version (the same link, or a second history), a gap, or not
// chained to it. decided is false when it is the head's very next link.
func positionStep(head *ChainHead, next RosterLink) (ChainStep, bool) {
	current := head.Roster
	version := next.RosterVersion
	if next.UserID != current.UserID {
		return refused(RefuseWrongAccount, version), true
	}
	if version <= current.RosterVersion {
		if version < current.RosterVersion {
			return ChainStep{Kind: StepRolledBack, HeadVersion: current.RosterVersion, ServedVersion: version}, true
		}
		if ctEqual(RosterLinkHash(next), head.Hash) {
			return ChainStep{Kind: StepUnchanged}, true
		}
		return ChainStep{Kind: StepEquivocation, Version: version}, true
	}
	if version != current.RosterVersion+1 {
		return refused(RefuseVersionGap, version), true
	}
	if !ctEqual(next.PrevRosterHash, head.Hash) {
		return refused(RefusePrevHashMismatch, version), true
	}
	if !ctEqual(next.RecoveryPub, current.RecoveryPub) {
		return refused(RefuseRecoveryKeyChanged, version), true
	}
	return ChainStep{}, false
}

// signatureRefusal — the co-signature (a device of N, or R) and the account
// signature over both; "" when they verify.
func signatureRefusal(current, next RosterLink, accountPublicKey []byte) string {
	auth := next.Authorization
	switch auth.Kind {
	case AuthGenesis:
		return RefuseGenesisAfterGenesis
	case AuthDevice:
		// The co-signer must be ACTIVE in the link being extended, and its
		// embedded credential must be the one that link listed for it — never
		// a credential looked up by id, which a seed holder could mint afresh.
		listed, ok := current.Entry(auth.DeviceID)
		if !ok {
			return RefuseCosignerNotActive
		}
		if auth.Credential.UserID != current.UserID || !EntryDescribes(listed, auth.Credential) {
			return RefuseCosignerCredentialMismatch
		}
		if !VerifyEd25519Strict(next.Cosig, CosignedBytes(next), auth.Credential.Ed25519Pub) {
			return RefuseBadCosignature
		}
	default:
		if !HasRecoveryKey(current.RecoveryPub) {
			return RefuseNoRecoveryKey
		}
		if !VerifyEd25519Strict(next.Cosig, CosignedBytes(next), current.RecoveryPub) {
			return RefuseBadCosignature
		}
	}
	if !VerifyEd25519Strict(next.AccountSig, AccountSignedBytes(next, next.Cosig), accountPublicKey) {
		return RefuseBadAccountSignature
	}
	return ""
}

// membershipRefusal — who `next` lists and revokes, against N: each id once,
// never in both sets, never back from revocation, every device of N kept as
// it was or revoked; the one change allowed to a kept entry is the
// co-signer's own renewal, judged in renewalRefusal.
func membershipRefusal(head *ChainHead, next RosterLink) string {
	current := head.Roster
	if hasDuplicateDevice(next) {
		return RefuseDuplicateDevice
	}
	if len(next.Devices) > WireMaxDevicesPerAccount {
		return RefuseDeviceLimit
	}
	nextRevoked := map[string]bool{}
	for _, r := range next.Revoked {
		nextRevoked[r.DeviceID] = true
	}
	renewing := ""
	if next.RenewedCredential != nil && next.Authorization.Kind == AuthDevice {
		renewing = next.Authorization.DeviceID
	}
	// A DEVICE KEEPS WHAT IT IS: one listed in both links is listed
	// identically, except the co-signer renewing its own window.
	for _, d := range next.Devices {
		if nextRevoked[d.DeviceID] {
			return RefuseDeviceInBothSets
		}
		if head.RevokedEver[d.DeviceID] {
			return RefuseRevokedDeviceReturned
		}
		before, listed := current.Entry(d.DeviceID)
		if listed && d.DeviceID != renewing && !sameEntry(before, d) {
			return RefuseCredentialReplaced
		}
	}
	// A device leaves only by revocation: dropped without one, its id never
	// enters the cumulative revoked set and a later link could list it again.
	for _, d := range current.Devices {
		if !next.HasDevice(d.DeviceID) && !nextRevoked[d.DeviceID] {
			return RefuseDroppedWithoutRevocation
		}
	}
	// Every id newly revoked is a device N listed — never another account's id —
	// revoked at this link's own issued_at; one carried keeps its date.
	revokedBefore := map[string]RevokedEntry{}
	for _, r := range current.Revoked {
		revokedBefore[r.DeviceID] = r
	}
	for _, r := range next.Revoked {
		was, carried := revokedBefore[r.DeviceID]
		if !carried && !current.HasDevice(r.DeviceID) {
			return RefuseRevokedNotListed
		}
		want := next.IssuedAt
		if carried {
			want = was.RevokedAt
		}
		if r.RevokedAt != want {
			return RefuseRevocationTimeMismatch
		}
		// The profile a removal committed to never moves afterwards.
		if carried && !r.ProfileAtRemoval.Equal(was.ProfileAtRemoval) {
			return RefuseRemovalProfileVersionChanged
		}
		// A new removal commits to what its signer could verify: a device to the profile it
		// opened (or none), a recovery — whose device reads nothing while pending — to nothing.
		if !carried {
			recovery := next.Authorization.Kind == AuthRecovery
			if recovery != (r.ProfileAtRemoval.State == ProfileUnverified) {
				return RefuseRemovalProfileCommitment
			}
		}
	}
	return ""
}

// renewalRefusal — the renewal: the co-signer's own, the same keys, a new
// window, nothing else; "" when there is none or it is sound.
func renewalRefusal(current, next RosterLink, issued int64) string {
	r := next.RenewedCredential
	if r == nil {
		return ""
	}
	auth := next.Authorization
	if auth.Kind != AuthDevice {
		return RefuseRenewalMalformed
	}
	c := auth.Credential
	until := mustTime(r.ExpiresAt)
	entry, listed := next.Entry(auth.DeviceID)
	if r.UserID != current.UserID ||
		r.DeviceID != auth.DeviceID ||
		!ctEqual(r.Ed25519Pub, c.Ed25519Pub) ||
		!ctEqual(r.X25519Pub, c.X25519Pub) ||
		!ctEqual(r.MlkemPub, c.MlkemPub) ||
		r.Suite != c.Suite ||
		r.CreatedAt != next.IssuedAt ||
		!(until > issued && until <= issued+CredentialTTLMs) ||
		!listed ||
		!EntryDescribes(entry, *r) {
		return RefuseRenewalMalformed
	}
	// Rule 4 as amended: the three identity keys stay, the delivery key
	// moves. A renewal is the one moment I_acct signs, so it is the one moment
	// the outer-seal key can rotate.
	if ctEqual(r.DeliveryKeysHash, c.DeliveryKeysHash) {
		return RefuseRenewalDeliveryKeyReused
	}
	return ""
}

// authorityAt — the co-signer's authority at issued_at: valid then,
// or the primary reviving alone (every other device of N lapsed, the link
// renewing it and revoking all of them, and nothing else). Returns whether the
// co-signer was valid, and the refusal ("" when it holds).
func authorityAt(current, next RosterLink, issued int64) (bool, string) {
	auth := next.Authorization
	if auth.Kind != AuthDevice || mustTime(auth.Credential.ExpiresAt) > issued {
		return true, ""
	}
	others := 0
	for _, d := range current.Devices {
		if d.DeviceID == auth.DeviceID {
			continue
		}
		others++
		if mustTime(d.CredExpiresAt) > issued {
			return false, RefuseCosignerExpired
		}
	}
	if current.PrimaryDeviceID != auth.DeviceID || next.RenewedCredential == nil {
		return false, RefuseCosignerExpired
	}
	newly := newlyRevokedIDs(current, next)
	allOthersRevoked := true
	for _, d := range current.Devices {
		if d.DeviceID != auth.DeviceID && !newly[d.DeviceID] {
			allOthersRevoked = false
		}
	}
	if len(next.Devices) != 1 || next.Devices[0].DeviceID != auth.DeviceID ||
		!keepsRevokedRecord(current, next) || len(newly) != others || !allOthersRevoked {
		return false, RefuseReviveMalformed
	}
	return false, ""
}

// newlyRevokedIDs — the ids `next` revokes that `current` did not list as revoked.
func newlyRevokedIDs(current, next RosterLink) map[string]bool {
	before := map[string]bool{}
	for _, r := range current.Revoked {
		before[r.DeviceID] = true
	}
	out := map[string]bool{}
	for _, r := range next.Revoked {
		if !before[r.DeviceID] {
			out[r.DeviceID] = true
		}
	}
	return out
}

// keepsRevokedRecord — every revoked entry of `current` is still in `next`,
// unchanged: nothing cleared.
func keepsRevokedRecord(current, next RosterLink) bool {
	for _, p := range current.Revoked {
		found := false
		for _, r := range next.Revoked {
			if r.DeviceID == p.DeviceID && r.RevokedAt == p.RevokedAt &&
				r.ProfileAtRemoval.Equal(p.ProfileAtRemoval) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	return true
}

// primaryRefusal — who may be primary in `next`; "" when allowed.
func primaryRefusal(current, next RosterLink, issued int64, cosignerValid bool) string {
	auth := next.Authorization
	prev := current.PrimaryDeviceID
	// The last valid device removing itself (pruning any lapsed one with it)
	// leaves no device and so no primary: "".
	if len(next.Devices) == 0 {
		if next.PrimaryDeviceID == "" && auth.Kind == AuthDevice {
			return ""
		}
		return RefusePrimaryNotListed
	}
	if !next.HasDevice(next.PrimaryDeviceID) {
		return RefusePrimaryNotListed
	}
	if auth.Kind == AuthRecovery {
		if current.HasDevice(next.PrimaryDeviceID) {
			return RefusePrimaryChangedWithoutAuthority
		}
		return ""
	}
	if auth.Kind != AuthDevice {
		return RefusePrimaryChangedWithoutAuthority
	}
	if next.HasDevice(prev) {
		if next.PrimaryDeviceID == prev {
			return ""
		}
		if auth.DeviceID != prev || !cosignerValid {
			return RefusePrimaryChangedWithoutAuthority
		}
		for _, d := range next.Devices {
			if !current.HasDevice(d.DeviceID) {
				return RefusePrimaryTransferMalformed
			}
		}
		if next.RenewedCredential != nil || !keepsRevokedRecord(current, next) {
			return RefusePrimaryTransferMalformed
		}
		for id := range newlyRevokedIDs(current, next) {
			was, ok := current.Entry(id)
			if !ok || mustTime(was.CredExpiresAt) > issued {
				return RefusePrimaryTransferMalformed
			}
		}
		return ""
	}
	// The primary is not listed any more: the co-signer takes the role, unless
	// it removed itself in this link — then the successor among those that stay.
	expected := auth.DeviceID
	if !next.HasDevice(auth.DeviceID) {
		expected = PrimarySuccessor(next.Devices)
	}
	if next.PrimaryDeviceID != expected {
		return RefusePrimaryChangedWithoutAuthority
	}
	return ""
}

// NoRecoveryKey is the `recovery_pub` a genesis commits to when the owner chose
// no recovery words: 32 zero bytes, never a key. Every recovery
// link under it is refused outright, and since a chain's recovery_pub never
// changes, such an account can never be given words later.
var NoRecoveryKey = make([]byte, 32)

// HasRecoveryKey reports whether a chain commits to a recovery key at all.
func HasRecoveryKey(recoveryPub []byte) bool {
	return !ctEqual(recoveryPub, NoRecoveryKey)
}

// hasDuplicateDevice — an id listed twice in `devices`, or twice in
// `revoked`. (Once in each is `device-in-both-sets`, judged after this.)
func hasDuplicateDevice(l RosterLink) bool {
	seen := make(map[string]bool, len(l.Devices))
	for _, d := range l.Devices {
		if seen[d.DeviceID] {
			return true
		}
		seen[d.DeviceID] = true
	}
	seenRevoked := make(map[string]bool, len(l.Revoked))
	for _, r := range l.Revoked {
		if seenRevoked[r.DeviceID] {
			return true
		}
		seenRevoked[r.DeviceID] = true
	}
	return false
}

// Walk results.
const (
	WalkAccepted  = "accepted"
	WalkUnchanged = "unchanged"
	WalkStopped   = "stopped"
)

// WalkResult — the outcome of applying served links in order.
type WalkResult struct {
	Kind string
	At   ChainStep
	Head *ChainHead
}

// WalkChain applies served links onto what we hold, one by one, and stops at
// the first one the rule does not accept, keeping everything before it.
func WalkChain(head *ChainHead, links []RosterLink, userID string, accountPublicKey, pinnedRootHash []byte) WalkResult {
	ordered := append([]RosterLink(nil), links...)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].RosterVersion < ordered[j].RosterVersion })
	current := head
	advanced := false
	for _, link := range ordered {
		var step ChainStep
		if current != nil {
			step = ExtendChain(current, link, accountPublicKey)
		} else {
			step = AcceptGenesis(link, userID, accountPublicKey, pinnedRootHash)
		}
		switch step.Kind {
		case StepExtended:
			current = step.Head
			advanced = true
			continue
		case StepUnchanged:
			continue
		}
		return WalkResult{Kind: WalkStopped, At: step, Head: current}
	}
	if current == nil {
		return WalkResult{Kind: WalkStopped, At: refused(RefuseGenesisMalformed, 0)}
	}
	if advanced {
		return WalkResult{Kind: WalkAccepted, Head: current}
	}
	return WalkResult{Kind: WalkUnchanged, Head: current}
}

func ctEqual(a, b []byte) bool {
	return len(a) == len(b) && subtle.ConstantTimeCompare(a, b) == 1
}

// BytesEqual is a constant-time comparison for handler code (verifier hashes,
// commits, keys).
func BytesEqual(a, b []byte) bool { return ctEqual(a, b) }

func sha256Sum(b []byte) []byte {
	sum := sha256.Sum256(b)
	return sum[:]
}

// SHA256 is SHA-256, for handler code (verifier hashes, link hashes).
func SHA256(b []byte) []byte { return sha256Sum(b) }
