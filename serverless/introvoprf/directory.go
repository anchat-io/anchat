package introvoprf

import (
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
)

// THE DIRECTORY KEY AND THE TAG OF A NAME.
//
// A stranger is found by a username or a pair code without the name reaching
// the server: the client blinds the name, the server evaluates it under the
// DIRECTORY KEY (directory-evaluate, BlindEvaluateBatch with its DLEQ proof
// against the key pinned in the config overlay's keys/directoryKeys.json) and the client
// unblinds to y. The tag the server stores and the client looks up is a hash of
// y, so the one function that maps a name to its tag is keyed by a secret only
// the server holds, and evaluated for the client without the server seeing the
// name:
//
//	dir_seed = HKDF-SHA-256(USERNAME_PEPPER, salt = empty, "anchat-directory-seed-v1", 32)
//	skD, pkD = DeriveKeyPair(dir_seed, "anchat-directory-key-v1")     -- permanent, no epoch
//	x        = canonicalBytes([ "anchat-directory-v1", form, normalized ])
//	y        = VOPRF Finalize(x, …)                                    -- 64 bytes
//	tag      = hex(SHA-256(canonicalBytes([ "anchat-directory-tag-v1", y ])))
//
// The writers of a name (user-create, username-check, username-set, the pair
// code's two writers) receive the plaintext anyway and compute the same tag
// with the non-blinded evaluation (Key.Evaluate): the tag a lookup finds is the
// tag they stored. It lives in this module, not in oramahost, because it needs
// the group arithmetic and oramahost builds against the standard library alone
// (scripts/serversql, the module-shape rule).
//
// The pepper is the namespace's permanent secret (oramahost/usertag.go): a new
// pepper is a new directory key, every stored tag orphaned and every pinned pkD
// wrong, exactly as rotating it orphaned the HMAC tags before. Neither the
// pepper, the seed, a name nor a tag is ever logged.

// Protocol labels: changing one is a new directory, never an edit.
const (
	DirectorySeedInfo   = "anchat-directory-seed-v1"
	DirectoryKeyInfo    = "anchat-directory-key-v1"
	DirectoryInputLabel = "anchat-directory-v1"
	DirectoryTagLabel   = "anchat-directory-tag-v1"
)

// The two forms a name is looked up in. A form is part of x, so a username and
// a pair code with the same letters never share a tag.
const (
	FormUsername = "username"
	FormCode     = "code"
)

// PepperBytes is USERNAME_PEPPER's length once decoded (oramahost
// UsernamePepperBytes; the two are held equal by oramahost's test).
const PepperBytes = 32

var (
	// ErrInvalidPepper: a pepper that is not PepperBytes long. The function
	// reading the secret refuses it first (NAMESPACE_MISCONFIGURED); reaching
	// here with one is that check skipped.
	ErrInvalidPepper = errors.New("introvoprf: the directory pepper must be 32 bytes")
	// ErrInvalidForm: a form that is neither FormUsername nor FormCode.
	ErrInvalidForm = errors.New("introvoprf: the directory form must be username or code")
	// ErrEmptyName: an empty normalised name. Normalising is the caller's
	// (oramahost NormalizeUsername / NormalizePairCode), and it never yields one.
	ErrEmptyName = errors.New("introvoprf: the directory name is empty")
)

// DirectorySeed is dir_seed: HKDF-SHA-256 of the pepper, empty salt, info
// "anchat-directory-seed-v1", 32 bytes.
func DirectorySeed(pepper []byte) ([]byte, error) {
	if len(pepper) != PepperBytes {
		return nil, ErrInvalidPepper
	}
	return hkdf.Key(sha256.New, pepper, nil, DirectorySeedInfo, SeedBytes)
}

// DirectoryKey is the namespace's directory key pair, derived from the pepper
// for each invocation and dropped with it (no private key is stored).
func DirectoryKey(pepper []byte) (Key, error) {
	seed, err := DirectorySeed(pepper)
	if err != nil {
		return Key{}, err
	}
	return DeriveKeyWithInfo(seed, []byte(DirectoryKeyInfo))
}

// DirectoryInput is x for a normalised name in a form.
func DirectoryInput(form, normalized string) ([]byte, error) {
	if form != FormUsername && form != FormCode {
		return nil, ErrInvalidForm
	}
	if normalized == "" {
		return nil, ErrEmptyName
	}
	return canonical([]byte(DirectoryInputLabel), []byte(form), []byte(normalized)), nil
}

// DirectoryTag is the tag of a directory output y: hex(SHA-256(canonicalBytes(
// ["anchat-directory-tag-v1", y]))), 64 lowercase hex characters.
func DirectoryTag(y []byte) string {
	sum := sha256.Sum256(canonical([]byte(DirectoryTagLabel), y))
	return hex.EncodeToString(sum[:])
}

// DirectoryTagOf is the tag of a normalised name in a form under this key: the
// value users.username_tag and user_settings.invite_code_tag hold.
func (k Key) DirectoryTagOf(form, normalized string) (string, error) {
	x, err := DirectoryInput(form, normalized)
	if err != nil {
		return "", err
	}
	y, err := k.Evaluate(x)
	if err != nil {
		return "", err
	}
	return DirectoryTag(y), nil
}

// DirectoryTagOf derives the directory key from the pepper and tags one name:
// what a function that writes or checks one name calls.
func DirectoryTagOf(pepper []byte, form, normalized string) (string, error) {
	k, err := DirectoryKey(pepper)
	if err != nil {
		return "", err
	}
	return k.DirectoryTagOf(form, normalized)
}

// canonical is canonicalBytes (src/data/crypto/v2/canonical.ts, oramahost
// CanonicalBytes): each field a 4-byte big-endian length and its bytes, so no
// concatenation of one input equals another. Written out here because this
// module imports nothing of oramahost; the directory vectors hold the two equal.
func canonical(fields ...[]byte) []byte {
	n := 0
	for _, f := range fields {
		n += 4 + len(f)
	}
	out := make([]byte, 0, n)
	for _, f := range fields {
		out = binary.BigEndian.AppendUint32(out, uint32(len(f)))
		out = append(out, f...)
	}
	return out
}
