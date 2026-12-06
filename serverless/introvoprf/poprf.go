package introvoprf

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"strconv"

	"github.com/gtank/ristretto255"
)

// THE TOKEN KEYS: RFC 9497 POPRF (mode 0x02), ristretto255-SHA512.
//
// Every blind token family has ONE root key per label, derived from the
// family's seed with no epoch:
//
//	skS, pkS = DeriveKeyPair(seed, root label)          (POPRF contextString)
//
// and the epoch is the POPRF's public INFO, which the client chooses and the
// server evaluates under:
//
//	m = HashToScalar("Info" ‖ I2OSP(len(info), 2) ‖ info)
//	t = skS + m,  evaluated = t⁻¹ · blinded,  tweakedKey = t·G = pkS + m·G
//	proof = DLEQ(G, tweakedKey; evaluated, blinded)
//	y = Hash(len ‖ input ‖ len ‖ info ‖ len ‖ unblinded ‖ "Finalize")
//
// The client computes tweakedKey itself from the PINNED pkS and the info it
// chose, and verifies the proof against it: an answer under another key or
// another info does not verify. So the app pins one public key per label
// (the config overlay's keys/introKeys.json, glogKeys.json) instead of one per month or day,
// and an epoch's key exists the moment its info does.
//
// The infos are protocol labels; changing one is a new token version:
//
//	intro   "anchat-intro-key-v1:"  ‖ decimal(YYYYMM)
//	lookup  "anchat-lookup-key-v1:" ‖ decimal(YYYYMM)
//	glog    "anchat-glog-write-v1:" / "anchat-glog-read-v1:" ‖ decimal(UTC day)   (glog.go)
//
// An answer names the root it was evaluated under by its KEY ID, the first 8
// bytes of SHA-256(pkS) in lowercase hex (KeyID), so a seed rotation can pin the
// old and the new root for an overlap and a client refuses an answer under a
// root it does not pin.

// Root labels: DeriveKeyPair's info for each family's root key. Protocol
// labels: a change is a new root, never an edit.
const (
	IntroRootLabel  = "anchat-intro-root-v1"
	LookupRootLabel = "anchat-lookup-root-v1"
	// LinkRootLabel: the root of the device-link tokens: a
	// link-relay rendezvous is opened with one, so the relay names no account.
	LinkRootLabel = "anchat-link-root-v1"
)

// POPRF info prefixes (the epoch follows in decimal).
const (
	IntroInfoPrefix  = "anchat-intro-key-v1:"
	LookupInfoPrefix = "anchat-lookup-key-v1:"
	LinkInfoPrefix   = "anchat-link-key-v1:"
)

// KeyIDBytes is how much of SHA-256(pkS) names a root: 8 bytes, 16 hex characters.
const KeyIDBytes = 8

// ErrInverse is RFC 9497's InverseError: t = skS + HashToScalar(info) is zero,
// which only an info chosen by someone who knows skS can cause. The server
// refuses it (and should replace the seed); probability 2^-252 by chance.
var ErrInverse = errors.New("introvoprf: the info maps to the root key (InverseError)")

// RootKey is a POPRF root key pair. The private scalar never leaves the package:
// it is derived from the seed for each invocation and dropped with it.
type RootKey struct {
	PublicKey [ElementBytes]byte
	// KeyID names the root in an answer (KeyID(PublicKey)).
	KeyID string
	sk    *ristretto255.Scalar
}

// KeyID is a root public key's id: hex(SHA-256(pkS)[:8]).
func KeyID(publicKey []byte) string {
	sum := sha256.Sum256(publicKey)
	return hex.EncodeToString(sum[:KeyIDBytes])
}

// DeriveRootKey is DeriveKeyPair(seed, label) in POPRF mode: a family's root.
func DeriveRootKey(seed []byte, label string) (RootKey, error) {
	return DeriveRootKeyWithInfo(seed, []byte(label))
}

// DeriveRootKeyWithInfo is DeriveKeyPair(seed, keyInfo) in POPRF mode, for any
// key info: every root goes through it, and so do the RFC's A.1.3 vectors (key
// info "test key").
func DeriveRootKeyWithInfo(seed, keyInfo []byte) (RootKey, error) {
	sk, pk, err := deriveKeyPair(poprfContext, seed, keyInfo)
	if err != nil {
		return RootKey{}, err
	}
	k := RootKey{sk: sk}
	copy(k.PublicKey[:], pk.Bytes())
	k.KeyID = KeyID(k.PublicKey[:])
	return k, nil
}

// DeriveIntroRoot and DeriveLookupRoot are the intro and lookup roots, both
// from INTRO_OPRF_SEED under their own labels.
func DeriveIntroRoot(seed []byte) (RootKey, error)  { return DeriveRootKey(seed, IntroRootLabel) }
func DeriveLookupRoot(seed []byte) (RootKey, error) { return DeriveRootKey(seed, LookupRootLabel) }

// DeriveLinkRoot is the device-link tokens' root, from
// INTRO_OPRF_SEED under its own label: a link token never redeems as an intro
// or a lookup token, and the three budgets never pay for each other.
func DeriveLinkRoot(seed []byte) (RootKey, error) { return DeriveRootKey(seed, LinkRootLabel) }

// IntroInfo is the intro tokens' POPRF info of a month: "anchat-intro-key-v1:" ‖
// decimal(YYYYMM). The month is the caller's to have judged (oramahost
// IntroKeyEpoch at issuance, IntroRedeemableEpoch / LookupRedeemableEpoch at
// redemption): which months are taken is the functions' rule, unchanged.
func IntroInfo(keyEpoch uint32) []byte {
	return []byte(IntroInfoPrefix + strconv.FormatUint(uint64(keyEpoch), 10))
}

// LookupInfo is the lookup tokens' POPRF info of a month.
func LookupInfo(keyEpoch uint32) []byte {
	return []byte(LookupInfoPrefix + strconv.FormatUint(uint64(keyEpoch), 10))
}

// LinkInfo is the device-link tokens' POPRF info of a month.
func LinkInfo(keyEpoch uint32) []byte {
	return []byte(LinkInfoPrefix + strconv.FormatUint(uint64(keyEpoch), 10))
}

// framedInfoScalar is m = HashToScalar("Info" ‖ I2OSP(len(info), 2) ‖ info).
func framedInfoScalar(info []byte) (*ristretto255.Scalar, error) {
	if len(info) > 0xffff {
		return nil, ErrInvalidInput
	}
	framed := make([]byte, 0, 4+2+len(info))
	framed = append(framed, "Info"...)
	framed = appendU16(framed, len(info))
	framed = append(framed, info...)
	return hashToScalar(framed, []byte("HashToScalar-"+poprfContext)), nil
}

// tweak is t = skS + m, refused when zero (InverseError).
func (k RootKey) tweak(info []byte) (*ristretto255.Scalar, error) {
	if k.sk == nil {
		return nil, ErrInvalidSeed
	}
	m, err := framedInfoScalar(info)
	if err != nil {
		return nil, err
	}
	t := ristretto255.NewScalar().Add(k.sk, m)
	if t.Equal(ristretto255.NewScalar()) == 1 {
		return nil, ErrInverse
	}
	return t, nil
}

// TweakedKey is the client's tweakedKey = pkS + HashToScalar(framed info)·G
// (RFC 9497 §3.3.3 Blind), from a public key alone: what a client verifies the proof
// against. Refuses a public key that is not a canonical non-identity element,
// and a tweaked key that is the identity (InvalidInputError).
func TweakedKey(publicKey, info []byte) ([ElementBytes]byte, error) {
	var out [ElementBytes]byte
	pk, err := decodeElement(publicKey)
	if err != nil {
		return out, err
	}
	m, err := framedInfoScalar(info)
	if err != nil {
		return out, err
	}
	tk := ristretto255.NewElement().Add(pk, ristretto255.NewElement().ScalarBaseMult(m))
	if tk.Equal(ristretto255.NewIdentityElement()) == 1 {
		return out, ErrInvalidInput
	}
	copy(out[:], tk.Bytes())
	return out, nil
}

// BlindEvaluateBatch evaluates every blinded element under the root tweaked by
// info, and proves in one DLEQ proof that all of them used tweakedKey (RFC 9497
// §3.3.3 BlindEvaluate, batched as §2.2.1 allows). The proof's randomness comes
// from crypto/rand.
func (k RootKey) BlindEvaluateBatch(blinded [][]byte, info []byte) ([][]byte, []byte, error) {
	var wide [64]byte
	if _, err := rand.Read(wide[:]); err != nil {
		return nil, nil, err
	}
	r, err := ristretto255.NewScalar().SetUniformBytes(wide[:])
	if err != nil {
		return nil, nil, err
	}
	return k.blindEvaluateBatch(blinded, info, r)
}

// BlindEvaluateBatchDerand is BlindEvaluateBatch with the proof's random scalar
// supplied (32 bytes, canonical, non-zero): the vectors' ProofRandomScalar. Never
// for a live answer: a repeated r with two different batches reveals t.
func (k RootKey) BlindEvaluateBatchDerand(blinded [][]byte, info, r []byte) ([][]byte, []byte, error) {
	rs, err := ristretto255.NewScalar().SetCanonicalBytes(r)
	if err != nil || rs.Equal(ristretto255.NewScalar()) == 1 {
		return nil, nil, ErrInvalidInput
	}
	return k.blindEvaluateBatch(blinded, info, rs)
}

func (k RootKey) blindEvaluateBatch(blinded [][]byte, info []byte, r *ristretto255.Scalar) ([][]byte, []byte, error) {
	if k.sk == nil {
		return nil, nil, ErrInvalidSeed
	}
	if len(blinded) == 0 || len(blinded) > MaxBatch {
		return nil, nil, ErrInvalidInput
	}
	cs := make([]*ristretto255.Element, len(blinded))
	for i, b := range blinded {
		c, err := decodeElement(b)
		if err != nil {
			return nil, nil, err
		}
		cs[i] = c
	}
	t, err := k.tweak(info)
	if err != nil {
		return nil, nil, err
	}
	tInv := ristretto255.NewScalar().Invert(t)
	tweaked := ristretto255.NewElement().ScalarBaseMult(t)
	ds := make([]*ristretto255.Element, len(blinded))
	evaluated := make([][]byte, len(blinded))
	for i, c := range cs {
		ds[i] = ristretto255.NewElement().ScalarMult(tInv, c)
		evaluated[i] = ds[i].Bytes()
	}
	// GenerateProof(t, G, tweakedKey, evaluatedElements, blindedElements).
	proof := generateProof(poprfContext, t, tweaked, ds, cs, r)
	return evaluated, proof, nil
}

// Evaluate is the server's own evaluation of an UNBLINDED input under info
// (RFC 9497 §3.3.3 Evaluate): what a redemption recomputes and compares, in
// constant time, with the token's y. 64 bytes.
func (k RootKey) Evaluate(input, info []byte) ([]byte, error) {
	if k.sk == nil {
		return nil, ErrInvalidSeed
	}
	if len(input) == 0 || len(input) > 0xffff {
		return nil, ErrInvalidInput
	}
	p := hashToGroup(poprfContext, input)
	if p.Equal(ristretto255.NewIdentityElement()) == 1 {
		return nil, ErrInvalidInput
	}
	t, err := k.tweak(info)
	if err != nil {
		return nil, err
	}
	e := ristretto255.NewElement().ScalarMult(ristretto255.NewScalar().Invert(t), p)
	return poprfFinalizeHash(input, info, e.Bytes()), nil
}

// VerifyToken recomputes y for (input, info) and compares it with the presented
// one in constant time. A y of the wrong length is simply unequal.
func (k RootKey) VerifyToken(input, info, y []byte) (bool, error) {
	want, err := k.Evaluate(input, info)
	if err != nil {
		return false, err
	}
	return subtle.ConstantTimeCompare(want, y) == 1, nil
}

// poprfFinalizeHash is POPRF Finalize's hash (RFC 9497 §3.3.3): I2OSP(len(input),
// 2) ‖ input ‖ I2OSP(len(info), 2) ‖ info ‖ I2OSP(len(element), 2) ‖ element ‖
// "Finalize".
func poprfFinalizeHash(input, info, element []byte) []byte {
	h := sha512.New()
	h.Write(u16(len(input)))
	h.Write(input)
	h.Write(u16(len(info)))
	h.Write(info)
	h.Write(u16(len(element)))
	h.Write(element)
	h.Write([]byte("Finalize"))
	return h.Sum(nil)
}
