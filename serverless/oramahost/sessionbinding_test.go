//go:build !wasip1

// The binding proof both keys make (sessionbinding.go): what holds, what a
// scripted attacker who holds a device's Ed25519 key — and no hardware key of
// the session it names — or who bends the spelling, cannot get past. The same
// cases are written to tests/vectors/session-binding-proof.json and the
// client's check (`src/infrastructure/auth/sessionKeyBinding.ts`) must reach the
// same verdict on each (tests/specs/session-key-binding.test.ts). Regenerate
// after a deliberate change:
// WRITE_SESSION_BINDING_VECTORS=1 go test -count=1 -run TestSessionBindingProof_vectors .
package oramahost

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type bindingVector struct {
	Name          string `json:"name"`
	UserID        string `json:"user_id"`
	DeviceID      string `json:"device_id"`
	Did           string `json:"did"`
	Ed25519Pub    string `json:"ed25519_pub"`
	BindingSig    string `json:"binding_sig"`
	SessionKeySig string `json:"session_key_sig"`
	SessionKeyJwk string `json:"session_key_jwk"`
	// "" when the proof holds, else the reason VerifySessionBindingProof gives.
	Want string `json:"want"`
}

func bindingVectors() []bindingVector {
	device := NewFakeDevice(NewFakeAccount("user-1", 0x11), "ios-own", 0x23)
	thief := NewFakeDevice(NewFakeAccount("user-1", 0x11), "android-removed", 0x24)
	own := NewFakeSessionKey(0x51)
	victim := NewFakeSessionKey(0x52)
	pub := base64.StdEncoding.EncodeToString(device.Key.Public().(ed25519.PublicKey))
	thiefPub := base64.StdEncoding.EncodeToString(thief.Key.Public().(ed25519.PublicKey))
	good := own.Proof("user-1", "ios-own", device.Key)
	v := func(name string, mut func(*bindingVector)) bindingVector {
		b := bindingVector{
			Name: name, UserID: "user-1", DeviceID: "ios-own", Did: own.Did, Ed25519Pub: pub,
			BindingSig: good.BindingSig, SessionKeySig: good.SessionKeySig, SessionKeyJwk: good.SessionKeyJwk,
		}
		mut(&b)
		return b
	}
	// The removed device's own Ed25519 key over the VICTIM's session: the
	// binding signature holds, nothing of the victim's hardware key does.
	foreign := thief.Key
	foreignSig := base64.StdEncoding.EncodeToString(ed25519.Sign(foreign, DeviceSessionMessage("user-1", "android-removed", victim.Did)))
	ownSigOverVictim := own.SignRaw(DeviceSessionMessage("user-1", "android-removed", victim.Did))
	raw, _ := base64.RawURLEncoding.DecodeString(good.SessionKeySig)
	der := derOf(raw)
	offCurve := sessionJwkPrefix + strings.Repeat("A", 42) + "E" + sessionJwkMiddle + strings.Repeat("A", 42) + "E" + sessionJwkSuffix
	return []bindingVector{
		v("both keys over this device and this session", func(*bindingVector) {}),
		v("a removed device's key binds a healthy phone's session, with no key of it", func(b *bindingVector) {
			b.DeviceID, b.Did, b.Ed25519Pub, b.BindingSig = "android-removed", victim.Did, thiefPub, foreignSig
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("...and signs over it with a hardware key that is not the victim's", func(b *bindingVector) {
			b.DeviceID, b.Did, b.Ed25519Pub, b.BindingSig = "android-removed", victim.Did, thiefPub, foreignSig
			b.SessionKeySig = ownSigOverVictim
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("the victim's public key presented, the thief's signature", func(b *bindingVector) {
			b.DeviceID, b.Did, b.Ed25519Pub, b.BindingSig = "android-removed", victim.Did, thiefPub, foreignSig
			b.SessionKeySig, b.SessionKeyJwk = ownSigOverVictim, victim.Jwk
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("a session key whose thumbprint is not the did", func(b *bindingVector) {
			b.SessionKeyJwk = victim.Jwk
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("the JWK in another spelling", func(b *bindingVector) {
			b.SessionKeyJwk = strings.Replace(good.SessionKeyJwk, `{"crv"`, `{ "crv"`, 1)
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("a point not on the curve", func(b *bindingVector) {
			b.SessionKeyJwk, b.Did = offCurve, SessionKeyThumbprint(offCurve)
			b.BindingSig = base64.StdEncoding.EncodeToString(ed25519.Sign(device.Key, DeviceSessionMessage("user-1", "ios-own", b.Did)))
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("a DER signature: one spelling only", func(b *bindingVector) {
			b.SessionKeySig = base64.RawURLEncoding.EncodeToString(der)
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("a padded signature", func(b *bindingVector) {
			b.SessionKeySig = base64.URLEncoding.EncodeToString(raw)
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("the session key's signature over another session", func(b *bindingVector) {
			b.SessionKeySig = own.SignRaw(DeviceSessionMessage("user-1", "ios-own", victim.Did))
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("the session key's signature over another device", func(b *bindingVector) {
			b.SessionKeySig = own.SignRaw(DeviceSessionMessage("user-1", "ios-other", own.Did))
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("the session key's signature over another account", func(b *bindingVector) {
			b.SessionKeySig = own.SignRaw(DeviceSessionMessage("user-2", "ios-own", own.Did))
			b.Want = ReasonSessionKeySigInvalid
		}),
		v("the device's signature by another device key", func(b *bindingVector) {
			b.BindingSig = base64.StdEncoding.EncodeToString(ed25519.Sign(thief.Key, DeviceSessionMessage("user-1", "ios-own", own.Did)))
			b.Want = ReasonBindingSigInvalid
		}),
		v("the device's signature over another session", func(b *bindingVector) {
			b.BindingSig = base64.StdEncoding.EncodeToString(ed25519.Sign(device.Key, DeviceSessionMessage("user-1", "ios-own", victim.Did)))
			b.Want = ReasonBindingSigInvalid
		}),
		v("no session key signature at all", func(b *bindingVector) {
			b.SessionKeySig = ""
			b.Want = ReasonSessionKeySigInvalid
		}),
	}
}

// derOf is r ‖ s as ASN.1 DER: the spelling the Android Keystore returns.
func derOf(raw []byte) []byte {
	enc := func(b []byte) []byte {
		v := new(big.Int).SetBytes(b).Bytes()
		if v[0]&0x80 != 0 {
			v = append([]byte{0}, v...)
		}
		return append([]byte{0x02, byte(len(v))}, v...)
	}
	body := append(enc(raw[:32]), enc(raw[32:])...)
	return append([]byte{0x30, byte(len(body))}, body...)
}

func TestSessionBindingProof_eachCase(t *testing.T) {
	for _, c := range bindingVectors() {
		pub, _ := base64.StdEncoding.DecodeString(c.Ed25519Pub)
		proof, reason := VerifySessionBindingProof(c.UserID, c.DeviceID, c.Did, pub, c.BindingSig, c.SessionKeySig, c.SessionKeyJwk)
		// MUTATION: the session key's signature not checked — a removed
		// device's own key binds any session, and the account ends that
		// session and signs its erasure.
		// MUTATION: the thumbprint not compared with the did — any key of
		// the attacker's own "proves" a victim's session.
		if reason != c.Want {
			t.Fatalf("%s: want %q, got %q", c.Name, c.Want, reason)
		}
		if reason == "" && (proof.BindingSig != c.BindingSig || proof.SessionKeySig != c.SessionKeySig || proof.SessionKeyJwk != c.SessionKeyJwk) {
			t.Fatalf("%s: the proof is not kept in the spelling it was verified in: %+v", c.Name, proof)
		}
	}
}

func TestSessionBindingProof_thumbprintIsTheGatewaysDid(t *testing.T) {
	k := NewFakeSessionKey(0x51)
	if len(k.Did) != 43 || SessionKeyThumbprint(k.Jwk) != k.Did {
		t.Fatalf("a did is 43 characters of base64url of the JWK's SHA-256: %q", k.Did)
	}
	if _, ok := SessionKeyFromJwk(k.Jwk); !ok {
		t.Fatal("the canonical JWK parses")
	}
}

func TestSessionBindingProof_vectors(t *testing.T) {
	out, err := json.MarshalIndent(bindingVectors(), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "session-binding-proof.json")
	if os.Getenv("WRITE_SESSION_BINDING_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the binding proof cases changed: run tests/specs/session-key-binding against the new ones — " +
			"WRITE_SESSION_BINDING_VECTORS=1 go test -count=1 -run TestSessionBindingProof_vectors .")
	}
}
