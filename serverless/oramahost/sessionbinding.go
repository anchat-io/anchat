package oramahost

// THE PROOF THAT A GATEWAY SESSION IS AN ANCHAT DEVICE'S, MADE BY BOTH KEYS
// (migration 0163).
//
// A binding pairs one of the account's AnChat devices (its key-set id, which
// the client states) with the gateway session it runs under (`did`: the RFC
// 7638 thumbprint of the install's P-256 hardware key, which the gateway
// proved). Two keys sign the same bytes, `DeviceSessionMessage(user, device,
// did)`:
//
//   - the device's Ed25519 key (`binding_sig`): this AnChat device claims the
//     session. On its own it proves nothing about the session: the key signs
//     whatever bytes it is handed, a binding over ANY `did` included — so a
//     removed device, or whoever holds its key, could name a healthy phone's
//     session as its own, and the account would end that session and sign
//     the statement a phone with no database erases itself on.
//   - the `did`'s own hardware key (`session_key_sig`, ES256): the session
//     claims the device. Only the install that holds the key can make it, and
//     the key never leaves the Secure Enclave / StrongBox. Its public key
//     travels as the canonical JWK the thumbprint is taken over
//     (`session_key_jwk`), so the check that it IS the `did`'s key is a hash.
//
// With both, the pairing is the two parties' own word, and no one else's. The
// same proof is made where a device asks to be admitted (a join request, a
// recovery start, a genesis), so the commit that admits it writes the binding
// at once (`AdmissionBindingOps`): no admitted device is ever without one, and
// a removed device's session is always known by proof.
//
// TinyGo verifies P-256 (crypto/ecdsa) — built and run under WASI for this
// change, raw r‖s and DER alike; only the raw form is taken here, so a
// signature has one spelling.

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/base64"
	"math/big"
	"strings"
)

// SessionBindingProof — what proves a session is a device's, in the one
// spelling each part is stored and served in.
type SessionBindingProof struct {
	// The device's Ed25519 signature over DeviceSessionMessage, standard base64.
	BindingSig string
	// The hardware key's ES256 signature over the same bytes: base64url (no
	// padding) of r ‖ s, 64 bytes.
	SessionKeySig string
	// The hardware key's public key: exactly the canonical RFC 7638 JWK.
	SessionKeyJwk string
}

// The canonical JWK of a P-256 key is fixed text around two 43-character
// base64url coordinates (RFC 7638: members in lexicographic order, no
// whitespace).
const (
	sessionJwkPrefix = `{"crv":"P-256","kty":"EC","x":"`
	sessionJwkMiddle = `","y":"`
	sessionJwkSuffix = `"}`
	coordinateB64Len = 43
)

// SessionKeyFromJwk parses the canonical JWK of a P-256 key, refusing any
// other spelling and any point not on the curve.
func SessionKeyFromJwk(jwk string) (*ecdsa.PublicKey, bool) {
	if len(jwk) != len(sessionJwkPrefix)+coordinateB64Len+len(sessionJwkMiddle)+coordinateB64Len+len(sessionJwkSuffix) ||
		!strings.HasPrefix(jwk, sessionJwkPrefix) || !strings.HasSuffix(jwk, sessionJwkSuffix) {
		return nil, false
	}
	rest := jwk[len(sessionJwkPrefix):]
	xText := rest[:coordinateB64Len]
	rest = rest[coordinateB64Len:]
	if !strings.HasPrefix(rest, sessionJwkMiddle) {
		return nil, false
	}
	yText := rest[len(sessionJwkMiddle) : len(sessionJwkMiddle)+coordinateB64Len]
	x, okX := strictB64URL(xText, 32)
	y, okY := strictB64URL(yText, 32)
	if !okX || !okY {
		return nil, false
	}
	curve := elliptic.P256()
	px, py := new(big.Int).SetBytes(x), new(big.Int).SetBytes(y)
	if !curve.IsOnCurve(px, py) {
		return nil, false
	}
	return &ecdsa.PublicKey{Curve: curve, X: px, Y: py}, true
}

// SessionKeyThumbprint is the gateway's id of a device key: base64url of the
// SHA-256 of its canonical JWK (RFC 7638), which is what `did` is.
func SessionKeyThumbprint(jwk string) string {
	sum := sha256.Sum256([]byte(jwk))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// VerifySessionKeySignature checks an ES256 signature (base64url r ‖ s) by
// the key `jwk` over `message`, and that the key's thumbprint is `did`.
func VerifySessionKeySignature(jwk, did string, message []byte, sigB64URL string) bool {
	if did == "" || SessionKeyThumbprint(jwk) != did {
		return false
	}
	key, ok := SessionKeyFromJwk(jwk)
	if !ok {
		return false
	}
	sig, ok := strictB64URL(sigB64URL, 64)
	if !ok {
		return false
	}
	digest := sha256.Sum256(message)
	r, s := new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])
	return ecdsa.Verify(key, digest[:], r, s)
}

// strictB64URL decodes unpadded base64url of exactly `length` bytes, in its one
// spelling (the re-encode must give the text back).
func strictB64URL(s string, length int) ([]byte, bool) {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(b) != length || base64.RawURLEncoding.EncodeToString(b) != s {
		return nil, false
	}
	return b, true
}

// Why a binding proof is refused: stable reasons, said to the caller.
const (
	ReasonBindingSigInvalid    = "binding_signature_invalid"
	ReasonSessionKeySigInvalid = "session_key_signature_invalid"
)

// VerifySessionBindingProof checks both signatures of a binding of `deviceID`
// (whose Ed25519 key is `ed25519Pub`, from the credential, never the request)
// to the session `did`, and returns the proof in its stored spelling. `reason`
// is "" when it holds.
func VerifySessionBindingProof(
	userID, deviceID, did string, ed25519Pub []byte,
	bindingSigB64, sessionKeySig, sessionKeyJwk string,
) (proof SessionBindingProof, reason string) {
	message := DeviceSessionMessage(userID, deviceID, did)
	bindingSig, ok := DecodeB64(bindingSigB64, 64)
	if !ok || !VerifyEd25519Strict(bindingSig, message, ed25519Pub) {
		return SessionBindingProof{}, ReasonBindingSigInvalid
	}
	if !VerifySessionKeySignature(sessionKeyJwk, did, message, sessionKeySig) {
		return SessionBindingProof{}, ReasonSessionKeySigInvalid
	}
	return SessionBindingProof{
		BindingSig:    B64Encode(bindingSig),
		SessionKeySig: sessionKeySig,
		SessionKeyJwk: sessionKeyJwk,
	}, ""
}

// AdmissionBindingOps — the binding of a device being admitted, written in the
// commit that admits it, under that commit's own condition (`guard`, the
// roster row being ours): the session it asked through, with the proof it
// made there. One device per session, as device-bind holds it: a binding of
// that session to another of the account's devices goes (with the keys kept
// for it, migration 0158), which no honest install produces (a new identity
// takes a new key), and a binding of the device itself is replaced.
func AdmissionBindingOps(userID, deviceID, did string, p SessionBindingProof, guard string, guardArgs []interface{}) []DBOp {
	with := func(args ...interface{}) []interface{} { return append(args, guardArgs...) }
	return []DBOp{
		Exec(
			`DELETE FROM revoked_device_keys
			  WHERE user_id = ? AND device_id IN (
			        SELECT device_id FROM device_session_bindings
			         WHERE user_id = ? AND session_device_id = ? AND device_id <> ?)
			    AND `+guard,
			with(userID, userID, did, deviceID)...,
		),
		Exec(
			`DELETE FROM device_session_bindings
			  WHERE user_id = ? AND session_device_id = ? AND device_id <> ? AND `+guard,
			with(userID, did, deviceID)...,
		),
		Exec(
			`INSERT INTO device_session_bindings
			   (user_id, device_id, session_device_id, binding_sig, session_key_sig, session_key_jwk, bound_at)
			 SELECT ?, ?, ?, ?, ?, ?, `+NowSQL+` WHERE `+guard+`
			 ON CONFLICT(user_id, device_id) DO UPDATE
			   SET session_device_id = excluded.session_device_id, binding_sig = excluded.binding_sig,
			       session_key_sig = excluded.session_key_sig, session_key_jwk = excluded.session_key_jwk,
			       bound_at = excluded.bound_at, session_ended_at = NULL`,
			with(userID, deviceID, did, p.BindingSig, p.SessionKeySig, p.SessionKeyJwk)...,
		),
	}
}
