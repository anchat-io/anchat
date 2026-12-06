//go:build !wasip1

package oramahost

// A gateway session key for tests: a P-256 key from a fixed seed, whose `did`
// is its real RFC 7638 thumbprint, signing deterministically (RFC 6979) so a
// shared vector is the same bytes on every run. The Go twin of
// `testSessionKey` in tests/helpers/sessionKey.ts — the same seed gives the same
// key, `did` and signature there.

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/sha256"
	"encoding/asn1"
	"encoding/base64"
	"math/big"
)

// FakeSessionKey — one install's hardware key, as the gateway knows it.
type FakeSessionKey struct {
	Key *ecdsa.PrivateKey
	// Jwk is the canonical JWK the thumbprint is taken over.
	Jwk string
	// Did is its thumbprint: the session's `did`.
	Did string
}

// NewFakeSessionKey makes the key whose scalar is SHA-256 of one `seedByte`.
func NewFakeSessionKey(seedByte byte) FakeSessionKey {
	curve := elliptic.P256()
	scalar := sha256.Sum256([]byte{seedByte})
	d := new(big.Int).SetBytes(scalar[:])
	d.Mod(d, new(big.Int).Sub(curve.Params().N, big.NewInt(1)))
	d.Add(d, big.NewInt(1))
	x, y := curve.ScalarBaseMult(d.FillBytes(make([]byte, 32)))
	key := &ecdsa.PrivateKey{PublicKey: ecdsa.PublicKey{Curve: curve, X: x, Y: y}, D: d}
	coord := func(v *big.Int) string { return base64.RawURLEncoding.EncodeToString(v.FillBytes(make([]byte, 32))) }
	jwk := sessionJwkPrefix + coord(x) + sessionJwkMiddle + coord(y) + sessionJwkSuffix
	return FakeSessionKey{Key: key, Jwk: jwk, Did: SessionKeyThumbprint(jwk)}
}

// SignRaw is the key's deterministic ES256 signature over message, as base64url r ‖ s.
func (k FakeSessionKey) SignRaw(message []byte) string {
	digest := sha256.Sum256(message)
	der, err := k.Key.Sign(nil, digest[:], crypto.SHA256)
	if err != nil {
		panic(err)
	}
	var sig struct{ R, S *big.Int }
	if _, err := asn1.Unmarshal(der, &sig); err != nil {
		panic(err)
	}
	raw := append(sig.R.FillBytes(make([]byte, 32)), sig.S.FillBytes(make([]byte, 32))...)
	return base64.RawURLEncoding.EncodeToString(raw)
}

// BindingProofJSON is the three proof fields a request carries, as JSON members
// (with a leading comma), for `deviceID` (whose I_dev is `deviceKey`) of
// `userID` binding this key's session.
func (k FakeSessionKey) BindingProofJSON(userID, deviceID string, deviceKey ed25519.PrivateKey) string {
	p := k.Proof(userID, deviceID, deviceKey)
	return `,"binding_sig":"` + p.BindingSig + `","session_key_sig":"` + p.SessionKeySig +
		`","session_key_jwk":` + quotedJSON(p.SessionKeyJwk)
}

// Proof is the binding proof itself, in its stored spelling.
func (k FakeSessionKey) Proof(userID, deviceID string, deviceKey ed25519.PrivateKey) SessionBindingProof {
	message := DeviceSessionMessage(userID, deviceID, k.Did)
	return SessionBindingProof{
		BindingSig:    base64.StdEncoding.EncodeToString(ed25519.Sign(deviceKey, message)),
		SessionKeySig: k.SignRaw(message),
		SessionKeyJwk: k.Jwk,
	}
}

func quotedJSON(s string) string {
	out := []byte{'"'}
	for _, c := range []byte(s) {
		if c == '"' || c == '\\' {
			out = append(out, '\\')
		}
		out = append(out, c)
	}
	return string(append(out, '"'))
}
