package oramahost

import (
	"bytes"
	"encoding/json"
	"fmt"
)

// The cipher suite on every object the server reads or writes — the Go side of `src/data/crypto/v2/cipherSuite.ts`.
//
// WHAT THE SERVER DOES WITH IT. Nothing it could be tricked into: the gateway is
// untrusted and the suite it is shown is a field of bytes a client has
// signed, so the server's job is only the one a client's parser has — read the
// suite, name a suite it does not know, name an object that carries none, and
// never turn either into "malformed" or into a signature that merely fails. A
// suite change rides in the bytes: the signed objects (credential, roster link,
// signed prekey, group-state link, device-action signatures) carry it as a field
// of what is signed, so it cannot be stripped or swapped in flight.
//
// ZERO IS NOT A SUITE. An absent JSON key, a zeroed column and an uninitialised
// integer all read as 0, and a registry that gave 0 a meaning would accept every
// one of them as that meaning.

// SuiteUnset is "no suite". It is never a suite.
const SuiteUnset = 0

// SuiteCurrent is the suite every object this build writes carries: suite 1,
// X25519 + ML-KEM-768 + XSalsa20-Poly1305 + Ed25519 (`CURRENT_SUITE` in TS).
const SuiteCurrent = 1

// SuiteSparsePQ is suite 2, the sparse post-quantum ratchet: a SESSION suite. Only the objects of a pairwise session
// name it — a handshake, a ratchet header, a session's sealed plaintexts —
// and no function reads one of those. Every object the server reads
// (a credential, a roster link, a signed prekey, a group-state link, a
// deposit, a device-action signature) keeps suite 1, so suite 2 on any of them
// is ReasonWrongScope.
const SuiteSparsePQ = 2

// The names a refusal carries. One for an object that names no suite (an object
// of an older shape), one for a suite this build does not know (update), one for
// a session suite on an object a session suite never names (the TS
// `SuiteScopeError`, `[SUITE_SCOPE]`).
const (
	ReasonNoSuite          = "no_suite"
	ReasonUnsupportedSuite = "unsupported_suite"
	ReasonWrongScope       = "wrong_scope"
)

// Which objects a suite may name (`SuiteScope` in TS).
const (
	ScopeEveryObject = "every-object"
	ScopeSession     = "session"
)

// knownSuites is every suite this build knows, with its scope. A suite is added
// and NEVER removed while any stored object might still carry it.
var knownSuites = map[int64]string{
	SuiteCurrent:  ScopeEveryObject,
	SuiteSparsePQ: ScopeSession,
}

// SuiteError is a suite fact: `Reason` is ReasonNoSuite, ReasonUnsupportedSuite,
// ReasonWrongScope, or for an advertised set ReasonNoSessionSuites /
// ReasonUnsupportedSessionSuites. It is never wrapped: callers read it with a type
// assertion (TinyGo's reflect cannot run errors.As).
type SuiteError struct {
	Reason string
	Suite  int64
	What   string
}

func (e *SuiteError) Error() string {
	switch e.Reason {
	case ReasonUnsupportedSuite:
		return fmt.Sprintf("%s uses cipher suite %d, which this version cannot read [%s]", e.What, e.Suite, e.Reason)
	case ReasonWrongScope:
		return fmt.Sprintf("%s names cipher suite %d, which names only the objects of a pairwise session [%s]", e.What, e.Suite, e.Reason)
	case ReasonNoSessionSuites:
		return fmt.Sprintf("%s advertises no session suite [%s]", e.What, e.Reason)
	case ReasonUnsupportedSessionSuites:
		return fmt.Sprintf("%s advertises session suites %#x, which this version cannot read [%s]", e.What, e.Suite, e.Reason)
	}
	return fmt.Sprintf("%s names no cipher suite [%s]", e.What, e.Reason)
}

// IsKnownSuite reports whether this build knows the suite, of either scope.
// Which objects may name it is RequireKnownSuite's.
func IsKnownSuite(suite int64) bool {
	_, ok := knownSuites[suite]
	return ok
}

// RequireKnownSuite is the strict reader of the suite of an object the server
// reads, which is never a session's: absent or nonsense is
// ReasonNoSuite, unknown is ReasonUnsupportedSuite, a session suite is
// ReasonWrongScope, a suite of every object is nil. `what` names the object,
// for the log.
func RequireKnownSuite(suite int64, what string) error {
	if suite <= SuiteUnset {
		return &SuiteError{Reason: ReasonNoSuite, Suite: suite, What: what}
	}
	scope, ok := knownSuites[suite]
	if !ok {
		return &SuiteError{Reason: ReasonUnsupportedSuite, Suite: suite, What: what}
	}
	if scope != ScopeEveryObject {
		return &SuiteError{Reason: ReasonWrongScope, Suite: suite, What: what}
	}
	return nil
}

// ─── the session suites a signed prekey advertises ─────

// The names a refusal of an advertised set carries: a set that names no suite
// (0, what an absent key or a zeroed column reads as), and a set that names a
// suite this build does not know or a bit no u16 bitmap has.
const (
	ReasonNoSessionSuites          = "no_session_suites"
	ReasonUnsupportedSessionSuites = "unsupported_session_suites"
)

// sessionSuitesBits is the width of the advertised set: a u16, bit n-1 for
// suite n (`ACCEPTED_SESSION_SUITES` in TS).
const sessionSuitesBits = 16

// SessionSuiteBit is the bit of suite n in an advertised set.
func SessionSuiteBit(suite int64) int64 { return int64(1) << uint(suite-1) }

// knownSessionSuitesMask is the bit of each suite this build knows, of either
// scope — a suite of every object (suite 1) names a session too, and a session
// suite (suite 2) names only that.
func knownSessionSuitesMask() int64 {
	var mask int64
	for suite := range knownSuites {
		if suite >= 1 && suite <= sessionSuitesBits {
			mask |= SessionSuiteBit(suite)
		}
	}
	return mask
}

// RequireSessionSuites is the reader of `session_suites`, the set a signed
// prekey advertises (anchat-prekey-v5). ZERO IS NOT A SET: 0 is
// ReasonNoSessionSuites; a negative value, a bit past the u16, or a set that
// names no suite this build knows is ReasonUnsupportedSessionSuites. A bit of a
// suite this build does not know BESIDE one it knows is kept as signed: it is how a later build
// introduces a suite, and the peer's selection
// ignores what it does not know. The server judges the shape
// only: the set is signed, and the peer verifies it. The error is a
// SuiteError, so AckSuiteRefusal answers it by its name.
func RequireSessionSuites(bitmap int64, what string) error {
	if bitmap == 0 {
		return &SuiteError{Reason: ReasonNoSessionSuites, Suite: bitmap, What: what}
	}
	// MUTATION: `bitmap&^mask != 0` (an unknown bit refused) — a later build's {2, 3}
	// prekey is refused by every server that does not know suite 3 yet.
	if bitmap < 0 || bitmap >= 1<<sessionSuitesBits || bitmap&knownSessionSuitesMask() == 0 {
		return &SuiteError{Reason: ReasonUnsupportedSessionSuites, Suite: bitmap, What: what}
	}
	return nil
}

// AsSuiteError returns the suite fact inside err, or nil when err is not one.
func AsSuiteError(err error) *SuiteError {
	if e, ok := err.(*SuiteError); ok {
		return e
	}
	return nil
}

// jsonSuite reads a `suite` field of a JSON object: a whole number, known to
// this build. A missing key, null, a string or a fraction is "no suite" — the
// TS parser (`requireKnownSuite`) refuses the same values by the same name.
func jsonSuite(raw json.RawMessage, what string) (int64, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0, &SuiteError{Reason: ReasonNoSuite, What: what}
	}
	var v float64
	if json.Unmarshal(trimmed, &v) != nil || v != float64(int64(v)) {
		return 0, &SuiteError{Reason: ReasonNoSuite, What: what}
	}
	suite := int64(v)
	if err := RequireKnownSuite(suite, what); err != nil {
		return suite, err
	}
	return suite, nil
}

// AckSuiteRefusal answers a request whose object names no suite, one this build
// does not read, or a session suite on an object of another kind, by that name
// (`details.reason`: no_suite / unsupported_suite / wrong_scope, or
// no_session_suites / unsupported_session_suites for an advertised set). Final: the same object is refused again however often it
// is sent. A suite fact is never worded as a malformed request or a signature
// that failed.
func AckSuiteRefusal(err error) {
	se := AsSuiteError(err)
	if se == nil {
		AckError("SERVER_ERROR", "not a suite refusal: "+err.Error(), false)
		return
	}
	AckReason("VALIDATION_FAILED", se.Reason, false, map[string]interface{}{"what": se.What})
}

// AckUnreadable answers a request object that did not parse: a suite fact by
// its own name (AckSuiteRefusal), anything else as a malformed request.
func AckUnreadable(err error) {
	if AsSuiteError(err) != nil {
		AckSuiteRefusal(err)
		return
	}
	AckError("VALIDATION_FAILED", err.Error(), false)
}
