package oramahost

import (
	"encoding/hex"
	"errors"
	"strings"
)

// THE USERNAME PEPPER AND THE TAGS IT KEYS.
//
// The server holds no readable username and no readable pair code: it holds the
// DIRECTORY TAG of each, hex(SHA-256(canonicalBytes(["anchat-directory-tag-v1",
// y]))) where y is the RFC 9497 VOPRF output of the name under the directory
// key, a key derived from this pepper (introvoprf.DirectoryTagOf). A searcher
// obtains the same y blindly (`directory.evaluate`), so a lookup finds the tag a
// writer stored without the name ever reaching the server.
//
// The pepper is a FUNCTION SECRET, 32 random bytes written as 64 hex characters,
// which the OWNER sets himself (`orama function secrets set USERNAME_PEPPER …`;
// secrets are never set or fetched by an agent). It is permanent for a
// namespace: a tag cannot be recomputed without the plaintext, so there is no
// rotation (a new pepper is a new directory key and a new pinned public key),
// and the secret is backed up with the namespace's others.
//
// A namespace without the secret cannot register, check, tag or look up a name.
// That is a MISCONFIGURATION, not a user error and not "no such name": it is
// said (NAMESPACE_MISCONFIGURED / username_pepper_missing, logged) and never
// answered as a name that is free or absent.

// UsernamePepperSecret is the name of the function secret.
const UsernamePepperSecret = "USERNAME_PEPPER"

// ReasonPepperMissing — the namespace has no usable pepper.
const ReasonPepperMissing = "username_pepper_missing"

// ErrNoPepper — the secret is absent or not 32 bytes of hex.
var ErrNoPepper = errors.New("the namespace has no USERNAME_PEPPER of 32 bytes (64 hex characters)")

// ParseUsernamePepper reads the secret's text: 64 hex characters.
func ParseUsernamePepper(secret string) ([]byte, error) {
	b, err := hex.DecodeString(strings.TrimSpace(secret))
	if err != nil || len(b) != UsernamePepperBytes {
		return nil, ErrNoPepper
	}
	return b, nil
}

// UsernamePepper reads the pepper from the namespace's secrets. The name is
// written out in the call (not through UsernamePepperSecret) because
// scripts/secrets-sync.mjs finds the secrets functions read by that literal
// form, the name as a string literal in the call; a test holds the two equal.
func UsernamePepper() ([]byte, error) { return ParseUsernamePepper(GetSecret("USERNAME_PEPPER")) }

// NormalizePairCode is a typed pair code in its stored form: spaces trimmed,
// upper case (codes are generated upper case). ok is false for a string that is
// not a code's shape (6 characters of the 32-symbol alphabet): such a string has
// no tag, and a lookup of it finds no one.
func NormalizePairCode(raw string) (string, bool) {
	code := strings.ToUpper(strings.TrimSpace(raw))
	return code, IsPairCodeShape(code)
}

// IsPairCodeShape mirrors the client STEALTH_CODE_REGEX (^[A-HJ-NP-Z2-9]{6}$ in
// src/features/subscription/stealthCode.ts) and the generator's alphabet:
// exactly 6 upper-case characters, A-Z without I and O, digits 2-9.
func IsPairCodeShape(s string) bool {
	if len(s) != 6 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'A' && c <= 'H') || (c >= 'J' && c <= 'N') || (c >= 'P' && c <= 'Z') || (c >= '2' && c <= '9')
		if !ok {
			return false
		}
	}
	return true
}

// ReasonInviteCodeTaken — the reason of the CONFLICT a pair code answers when
// another account already holds its tag. Final: the device generates another
// code and sends that.
const ReasonInviteCodeTaken = "invite_code_taken"

// AckPepperOrFail reads the pepper and, when it cannot, says so and reports
// ok=false. The caller returns.
//
// A namespace with no pepper is the OPERATOR's to fix, never the user's write
// that is wrong: it is answered NAMESPACE_MISCONFIGURED, retryable,
// so a queued write (a pair code, a rename) waits in the outbox without spending
// an attempt — exactly as it waits for the minimum builds — and lands once the
// secret is set. It was a final SERVER_ERROR, and the device closed the write for
// good while its own row kept the value the server never took. One place, so
// every function that tags a name answers the same.
func AckPepperOrFail(op string) (pepper []byte, ok bool) {
	p, err := UsernamePepper()
	if err != nil {
		LogError(op + ": " + err.Error())
		AckReason("NAMESPACE_MISCONFIGURED", ReasonPepperMissing, true, nil)
		return nil, false
	}
	return p, true
}
