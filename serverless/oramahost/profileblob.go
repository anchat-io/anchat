package oramahost

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"strings"
)

// THE PROFILE BLOB, AS THE GATEWAY SEES IT.
//
// The server stores two fixed-size ciphertexts per account and cannot read
// either. What it CAN do is what `groupstateguard.go` does for a chain link:
// refuse, before a write, a blob no reader would accept — a signature that does
// not verify, a header that names another user's tier or version, a size that
// is wrong. This is a liveness guard, not trust: every reader still runs the
// whole reader rule (src/data/crypto/v2/profileBlob.ts) against the owner's
// roster, and a compromised gateway is what that rule is for.
//
// The bytes are written by TypeScript and read here: tests/vectors/profile-v2.json
// is produced by tests/specs/profile-v2-vectors.test.ts and read unchanged by
// profileblob_test.go.

const (
	// ProfileFormat is the blob's first byte. Format 2 carries the signer's
	// roster version — the account's roster head when the profile was published, signed — so a
	// reader judges the signer against the roster of that moment. The publish checks it is the
	// head (ProfileRefusedRosterNotHead): a removed device cannot back-date one.
	ProfileFormat = 2
	// ProfileSuiteCurrent is SuiteCurrent (suite.go), the one suite this build
	// knows. A blob under another is refused BY NAME
	// (ProfileRefusedUnsupportedSuite), never as a bad signature.
	ProfileSuiteCurrent = SuiteCurrent

	ProfileTierFull = 1
	ProfileTierCard = 2

	profileNonceBytes = 24
	profileCtBytes    = 1024 + 16
	profileSigBytes   = 64
	// profileMaxDeviceIDBytes mirrors MAX_DEVICE_ID_BYTES.
	profileMaxDeviceIDBytes = 128

	labelProfileSignature = "anchat-profile-v3"
)

// Why a blob was refused, named in `details.reason`. Each is a different finding.
const (
	ProfileRefusedUnreadable       = "profile_unreadable"
	ProfileRefusedUnsupportedSuite = "unsupported_cipher_suite"
	ProfileRefusedWrongTier        = "profile_wrong_tier"
	ProfileRefusedNotThisRequest   = "profile_not_this_request"
	ProfileRefusedBadSignature     = "profile_bad_signature"
	ProfileRefusedSignerNotADevice = "profile_signer_not_a_device"
	ProfileRefusedEpochOutOfRange  = "profile_epoch_out_of_range"
	ProfileRefusedVersionNotNext   = "profile_version_not_next"
	// The blob names a roster version other than the account's roster head at the publish:
	// back-dated (or ahead). A removed device that kept K_p cannot claim a roster it was in.
	ProfileRefusedRosterNotHead = "profile_roster_version_not_head"
)

// ProfileBlobError is a refusal with its reason.
type ProfileBlobError struct{ Reason, Detail string }

func (e *ProfileBlobError) Error() string { return e.Reason + ": " + e.Detail }

func profileRefuse(reason, detail string) error { return &ProfileBlobError{reason, detail} }

// ProfileSuiteRefusal is the registry's word on the suite of a profile blob or a
// keyring, "" when it is read. A session suite (suite 2) is
// ReasonWrongScope: a profile object is never a session's, which is the fact the
// client names too (`SuiteScopeError`). No suite and an unknown suite keep their
// one name, ProfileRefusedUnsupportedSuite, as before. A suite of every object
// other than ProfileSuiteCurrent is refused by that name as well: the profile
// format is defined under suite 1 alone, and a new suite of every object would
// bring its own reader of these bytes.
func ProfileSuiteRefusal(suite int) string {
	if err := RequireKnownSuite(int64(suite), "profile object"); err != nil {
		if AsSuiteError(err).Reason == ReasonWrongScope {
			return ReasonWrongScope
		}
		return ProfileRefusedUnsupportedSuite
	}
	if suite != ProfileSuiteCurrent {
		return ProfileRefusedUnsupportedSuite
	}
	return ""
}

// ProfileBlobHeader is a blob's fields, parsed but not yet judged.
type ProfileBlobHeader struct {
	Suite          int
	Tier           int
	Epoch          int64
	Version        int64
	RosterVersion  int64
	SignerDeviceID string
	Nonce          []byte
	Ct             []byte
	Sig            []byte
}

// ParseProfileBlob reads the framing (profileWire.ts decodeProfileBlob): exact
// length, nothing after the signature. An unknown format is unreadable; an
// unknown suite is its own refusal, checked before anything else past the format.
func ParseProfileBlob(b []byte) (ProfileBlobHeader, error) {
	var h ProfileBlobHeader
	if len(b) < 3 {
		return h, profileRefuse(ProfileRefusedUnreadable, "truncated")
	}
	if b[0] != ProfileFormat {
		return h, profileRefuse(ProfileRefusedUnreadable, "unknown format")
	}
	if reason := ProfileSuiteRefusal(int(b[1])); reason != "" {
		return h, profileRefuse(reason, "not a suite a profile blob is read under")
	}
	h.Suite = int(b[1])
	h.Tier = int(b[2])
	o := 3
	if len(b) < o+4+8+8+2 {
		return h, profileRefuse(ProfileRefusedUnreadable, "truncated header")
	}
	h.Epoch = int64(binary.BigEndian.Uint32(b[o:]))
	o += 4
	version := binary.BigEndian.Uint64(b[o:])
	o += 8
	if version > maxSafeInteger {
		return h, profileRefuse(ProfileRefusedUnreadable, "version out of range")
	}
	h.Version = int64(version)
	rosterVersion := binary.BigEndian.Uint64(b[o:])
	o += 8
	if rosterVersion < 1 || rosterVersion > maxSafeInteger {
		return h, profileRefuse(ProfileRefusedUnreadable, "roster_version out of range")
	}
	h.RosterVersion = int64(rosterVersion)
	idLen := int(binary.BigEndian.Uint16(b[o:]))
	o += 2
	if idLen == 0 || idLen > profileMaxDeviceIDBytes || len(b) < o+idLen {
		return h, profileRefuse(ProfileRefusedUnreadable, "signer_device_id length")
	}
	h.SignerDeviceID = string(b[o : o+idLen])
	o += idLen
	if len(b) != o+profileNonceBytes+profileCtBytes+profileSigBytes {
		return h, profileRefuse(ProfileRefusedUnreadable, "length")
	}
	h.Nonce = b[o : o+profileNonceBytes]
	o += profileNonceBytes
	h.Ct = b[o : o+profileCtBytes]
	o += profileCtBytes
	h.Sig = b[o:]
	return h, nil
}

// ProfileSignedBytes is what the signing device signs (profileSignedBytes in
// profileBlob.ts): length-framed, the digest of nonce ∥ ct last.
func ProfileSignedBytes(userID string, h ProfileBlobHeader) []byte {
	body := append(append([]byte{}, h.Nonce...), h.Ct...)
	digest := sha256.Sum256(body)
	return CanonicalBytes(labelProfileSignature, userID, h.Suite, h.Tier, h.Epoch, h.Version,
		h.RosterVersion, h.SignerDeviceID, digest[:])
}

// VerifyProfileBlob parses a blob and checks its signature against the signing
// device's stored key. The caller has already established that the device is
// active in the owner's roster (ActiveDeviceKey) and passes its key.
func VerifyProfileBlob(userID string, wantTier int, blob []byte, devicePub []byte) (ProfileBlobHeader, error) {
	h, err := ParseProfileBlob(blob)
	if err != nil {
		return h, err
	}
	if h.Tier != wantTier || (h.Tier != ProfileTierFull && h.Tier != ProfileTierCard) {
		return h, profileRefuse(ProfileRefusedWrongTier, "the blob names another tier than its slot")
	}
	if h.Epoch < 1 {
		return h, profileRefuse(ProfileRefusedEpochOutOfRange, "epoch 0")
	}
	if !VerifyEd25519Strict(h.Sig, ProfileSignedBytes(userID, h), devicePub) {
		return h, profileRefuse(ProfileRefusedBadSignature, "the signature does not verify")
	}
	return h, nil
}

// ProfilePairAgrees — the two blobs of one publish carry the same epoch, version
// and signer; they differ only in tier. A pair that disagrees is not one publish.
func ProfilePairAgrees(full, card ProfileBlobHeader) error {
	if full.Epoch != card.Epoch || full.Version != card.Version || full.SignerDeviceID != card.SignerDeviceID ||
		full.RosterVersion != card.RosterVersion {
		return profileRefuse(ProfileRefusedNotThisRequest, "the full and card blobs differ in epoch, version, roster version or signer")
	}
	return nil
}

// =============================================================================
// Usernames (the tag is the directory's, introvoprf.DirectoryTagOf)
// =============================================================================

const (
	// UsernamePepperBytes — USERNAME_PEPPER is 32 random bytes, a function secret
	// the owner sets himself. It is permanent for a namespace.
	UsernamePepperBytes = 32
)

// ErrUsernameNotNormal — a name outside the username rule has no tag.
var ErrUsernameNotNormal = errors.New("username does not match the username rule")

// NormalizeUsername lowercases a name the username rule accepts (validators.ts:
// a letter, then letters, digits or underscore, 1-32 characters, ASCII).
func NormalizeUsername(name string) (string, error) {
	if len(name) == 0 || len(name) > 32 {
		return "", ErrUsernameNotNormal
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		isLetter := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		isDigit := c >= '0' && c <= '9'
		if i == 0 && !isLetter {
			return "", ErrUsernameNotNormal
		}
		if !isLetter && !isDigit && c != '_' {
			return "", ErrUsernameNotNormal
		}
	}
	return strings.ToLower(name), nil
}
