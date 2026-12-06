// Package introvoprf is the server half of AnChat's oblivious PRFs, RFC 9497
// over ristretto255-SHA512, in two of its modes:
//
//   - VOPRF (mode 0x01, this file): the DIRECTORY key (directory.go), one
//     permanent key with no epoch;
//   - POPRF (mode 0x02, poprf.go): the blind TOKENS — intro and lookup and
//     the group log's write and read tokens (glog.go). One ROOT
//     key per token label, and the epoch (the month, the day) is the POPRF's
//     public info, so the app pins one public key per label and not one per
//     epoch.
//
// The client half is the Rust core (native/crypto-core/src/voprf.rs, the voprf
// crate); this package is the second, independent implementation of the same
// suite, and tests/vectors/voprf.json (Appendix A.1.2) and
// tests/vectors/poprf.json (Appendix A.1.3) hold both to the RFC's own vectors
// and to ours. Only the functions that issue or redeem tokens, or that write or
// look up a directory tag, import it, so a change here moves no other build.
//
// Why verifiable: the client checks the DLEQ proof against a public key it
// pinned in the app (the config overlay's keys/directoryKeys.json, introKeys.json,
// glogKeys.json), so the server cannot evaluate one user under a key of its own
// and recognise that user at redemption (design S4, key consistency).
//
// What the server learns at issuance is the blinded elements: each is the input's
// point times a fresh uniform scalar, so in a prime-order group it is a uniform
// element whatever the input, even to an unbounded server (RFC 9497 §7.1,
// "Unconditional input secrecy", which it also names unlinkability). Hence a
// redemption cannot be linked to the issuance that produced it.
//
// Group arithmetic: github.com/gtank/ristretto255 (RFC 9496 §4.3/§4.4) over
// filippo.io/edwards25519. Every multiplication by the private key is the
// constant-time ScalarMult; only public composites use the variable-time
// multi-scalar multiplication.
package introvoprf

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/binary"
	"encoding/hex"
	"errors"

	"github.com/gtank/ristretto255"
)

// Sizes of the suite (RFC 9497 §4.1: Ne = Ns = 32, Nh = 64) and of our token nonce.
const (
	ElementBytes = 32
	ScalarBytes  = 32
	OutputBytes  = 64
	ProofBytes   = 64
	NonceBytes   = 32
)

// SeedBytes is the length of INTRO_OPRF_SEED once its 64 hex characters are decoded.
const SeedBytes = 32

// MaxBatch bounds one issuance. The largest day's budget is 60 (PREMIUM/VIP); the bound keeps one request's cost known (two scalar mults per
// element plus one multi-scalar mult) whatever a caller sends. The Rust core
// refuses the same bound on the client side (VOPRF_MAX_BATCH).
const MaxBatch = 64

// TokenLabel and LookupTokenLabel are protocol labels (the head of a token's
// input): changing one is a new token version, never an edit. The lookup tokens
// are the intro machinery under labels and a root key of
// their own (poprf.go), so a lookup token never redeems as an intro token, and
// the two budgets never pay for each other.
const (
	TokenLabel       = "anchat-intro-token-v1"
	LookupTokenLabel = "anchat-lookup-token-v1"
	// LinkTokenLabel heads a device-link token's input.
	LinkTokenLabel = "anchat-link-token-v1"
)

// TokenInputBytes is len(TokenLabel) + 4 + NonceBytes (57).
const TokenInputBytes = len(TokenLabel) + 4 + NonceBytes

// LookupTokenInputBytes is len(LookupTokenLabel) + 4 + NonceBytes (58).
const LookupTokenInputBytes = len(LookupTokenLabel) + 4 + NonceBytes

// LinkTokenInputBytes is len(LinkTokenLabel) + 4 + NonceBytes (56).
const LinkTokenInputBytes = len(LinkTokenLabel) + 4 + NonceBytes

// contextString = "OPRFV1-" ‖ I2OSP(mode, 1) ‖ "-" ‖ identifier (RFC 9497 §3.1),
// per mode: every DST of the suite carries it, so a VOPRF key, input or proof is
// never a POPRF one.
const (
	voprfContext = "OPRFV1-\x01-ristretto255-SHA512"
	poprfContext = "OPRFV1-\x02-ristretto255-SHA512"
)

var (
	// ErrInvalidElement: a blinded element that is not the canonical encoding of
	// a ristretto255 element, or is the identity. RFC 9497 §3.3 and §4.1
	// (DeserializeElement) require both checks of every element off the wire.
	ErrInvalidElement = errors.New("introvoprf: not a canonical non-identity ristretto255 element")
	// ErrInvalidSeed: a seed that is not SeedBytes long, or hex that is not 64
	// hex characters.
	ErrInvalidSeed = errors.New("introvoprf: the seed must be 32 bytes (64 hex characters)")
	// ErrInvalidInput: an input the suite cannot evaluate (empty, longer than
	// 2^16-1 bytes, or hashing to the identity), or a batch outside 1..MaxBatch.
	ErrInvalidInput = errors.New("introvoprf: invalid input")
	// ErrDeriveKeyPair: DeriveKeyPair drew 256 zero scalars (RFC 9497 §3.2.1).
	// Probability 2^-64000: a broken hash, never a normal outcome.
	ErrDeriveKeyPair = errors.New("introvoprf: DeriveKeyPair found no non-zero scalar")
)

// Key is a VOPRF key pair (the directory key). The private scalar never leaves
// the package: it is derived from the seed for each invocation and dropped with
// it.
type Key struct {
	PublicKey [ElementBytes]byte
	sk        *ristretto255.Scalar
	pk        *ristretto255.Element
}

// ParseSeedHex decodes INTRO_OPRF_SEED. The secret is the owner's (Infisical);
// an absent one is the caller's NAMESPACE_MISCONFIGURED, a malformed one this.
func ParseSeedHex(s string) ([]byte, error) {
	if len(s) != 2*SeedBytes {
		return nil, ErrInvalidSeed
	}
	seed, err := hex.DecodeString(s)
	if err != nil {
		return nil, ErrInvalidSeed
	}
	return seed, nil
}

// DeriveKeyWithInfo is RFC 9497 §3.2.1 DeriveKeyPair(seed, info) in VOPRF
// mode: the directory key goes through it, and so do the RFC's own A.1.2 vectors
// (info "test key"), so the code the RFC holds is the code that runs. The seed
// is SeedBytes long; an info longer than 2^16-1 bytes cannot be framed.
func DeriveKeyWithInfo(seed, info []byte) (Key, error) {
	sk, pk, err := deriveKeyPair(voprfContext, seed, info)
	if err != nil {
		return Key{}, err
	}
	k := Key{sk: sk, pk: pk}
	copy(k.PublicKey[:], pk.Bytes())
	return k, nil
}

// deriveKeyPair is RFC 9497 §3.2.1 DeriveKeyPair under a mode's contextString.
func deriveKeyPair(ctx string, seed, info []byte) (*ristretto255.Scalar, *ristretto255.Element, error) {
	if len(seed) != SeedBytes {
		return nil, nil, ErrInvalidSeed
	}
	if len(info) > 0xffff {
		return nil, nil, ErrInvalidInput
	}
	deriveInput := make([]byte, 0, len(seed)+2+len(info)+1)
	deriveInput = append(deriveInput, seed...)
	deriveInput = appendU16(deriveInput, len(info))
	deriveInput = append(deriveInput, info...)
	deriveInput = append(deriveInput, 0)
	dst := []byte("DeriveKeyPair" + ctx)
	zero := ristretto255.NewScalar()
	for counter := 0; counter <= 255; counter++ {
		deriveInput[len(deriveInput)-1] = byte(counter)
		sk := hashToScalar(deriveInput, dst)
		if sk.Equal(zero) == 1 {
			continue
		}
		return sk, ristretto255.NewElement().ScalarBaseMult(sk), nil
	}
	return nil, nil, ErrDeriveKeyPair
}

// BlindEvaluateBatch evaluates every blinded element under the key and proves,
// in one DLEQ proof, that all of them used the key whose public half is pinned
// (RFC 9497 §3.3.2 BlindEvaluate, batched with §2.2.1 GenerateProof and
// ComputeCompositesFast). The proof's randomness comes from crypto/rand.
func (k Key) BlindEvaluateBatch(blinded [][]byte) ([][]byte, []byte, error) {
	var wide [64]byte
	if _, err := rand.Read(wide[:]); err != nil {
		return nil, nil, err
	}
	r, err := ristretto255.NewScalar().SetUniformBytes(wide[:])
	if err != nil {
		return nil, nil, err
	}
	return k.blindEvaluateBatch(blinded, r)
}

// BlindEvaluateBatchDerand is BlindEvaluateBatch with the proof's random scalar
// supplied (32 bytes, canonical, non-zero): the vectors' ProofRandomScalar. Never
// for a live answer: a repeated r with two different batches reveals the key.
func (k Key) BlindEvaluateBatchDerand(blinded [][]byte, r []byte) ([][]byte, []byte, error) {
	rs, err := ristretto255.NewScalar().SetCanonicalBytes(r)
	if err != nil || rs.Equal(ristretto255.NewScalar()) == 1 {
		return nil, nil, ErrInvalidInput
	}
	return k.blindEvaluateBatch(blinded, rs)
}

func (k Key) blindEvaluateBatch(blinded [][]byte, r *ristretto255.Scalar) ([][]byte, []byte, error) {
	if k.sk == nil {
		return nil, nil, ErrInvalidSeed
	}
	if len(blinded) == 0 || len(blinded) > MaxBatch {
		return nil, nil, ErrInvalidInput
	}
	cs := make([]*ristretto255.Element, len(blinded))
	ds := make([]*ristretto255.Element, len(blinded))
	evaluated := make([][]byte, len(blinded))
	for i, b := range blinded {
		c, err := decodeElement(b)
		if err != nil {
			return nil, nil, err
		}
		cs[i] = c
		ds[i] = ristretto255.NewElement().ScalarMult(k.sk, c)
		evaluated[i] = ds[i].Bytes()
	}
	// RFC 9497 §3.3.2: GenerateProof(skS, G, pkS, blindedElements, evaluatedElements).
	proof := generateProof(voprfContext, k.sk, k.pk, cs, ds, r)
	return evaluated, proof, nil
}

// Evaluate is the server's own evaluation of an UNBLINDED input (RFC 9497
// §3.3.2, "Evaluate"): what a name writer computes a directory tag from
// (DirectoryTagOf). 64 bytes.
func (k Key) Evaluate(input []byte) ([]byte, error) {
	if k.sk == nil {
		return nil, ErrInvalidSeed
	}
	if len(input) == 0 || len(input) > 0xffff {
		return nil, ErrInvalidInput
	}
	p := hashToGroup(voprfContext, input)
	if p.Equal(ristretto255.NewIdentityElement()) == 1 {
		return nil, ErrInvalidInput
	}
	t := ristretto255.NewElement().ScalarMult(k.sk, p)
	return finalizeHash(input, t.Bytes()), nil
}

// TokenInput is the intro token's input x = "anchat-intro-token-v1" ‖ u32be(key_epoch) ‖ t.
// The epoch stays in the input although the POPRF info binds it too (poprf.go):
// the input and the spent hash are what they were, so the spend tables keep
// their meaning. The caller has already refused a nonce that is not NonceBytes
// long (the request's shape, VALIDATION_FAILED): a wrong length here is a defect
// in the caller and panics rather than producing an input no client ever builds.
func TokenInput(keyEpoch uint32, nonce []byte) []byte {
	return tokenInput("introvoprf.TokenInput", TokenLabel, keyEpoch, nonce)
}

// LookupTokenInput is the lookup token's input x = "anchat-lookup-token-v1" ‖
// u32be(key_epoch) ‖ t, with TokenInput's contract on the nonce.
func LookupTokenInput(keyEpoch uint32, nonce []byte) []byte {
	return tokenInput("introvoprf.LookupTokenInput", LookupTokenLabel, keyEpoch, nonce)
}

// LinkTokenInput is a device-link token's x = "anchat-link-token-v1" ‖
// u32be(key_epoch) ‖ t, with TokenInput's contract on the nonce.
func LinkTokenInput(keyEpoch uint32, nonce []byte) []byte {
	return tokenInput("introvoprf.LinkTokenInput", LinkTokenLabel, keyEpoch, nonce)
}

func tokenInput(caller, label string, keyEpoch uint32, nonce []byte) []byte {
	if len(nonce) != NonceBytes {
		panic(caller + ": the nonce must be 32 bytes; the request's shape check was skipped")
	}
	x := make([]byte, 0, len(label)+4+NonceBytes)
	x = append(x, label...)
	x = binary.BigEndian.AppendUint32(x, keyEpoch)
	return append(x, nonce...)
}

// TokenHash is the spent key of an intro or lookup token: hex(SHA-256(x)). x
// holds the epoch, so the hash binds it. Never the token itself, so the spend
// table holds nothing that can be redeemed.
func TokenHash(input []byte) string {
	sum := sha256.Sum256(input)
	return hex.EncodeToString(sum[:])
}

// --- RFC 9497 internals ------------------------------------------------------

func decodeElement(b []byte) (*ristretto255.Element, error) {
	if len(b) != ElementBytes {
		return nil, ErrInvalidElement
	}
	e, err := ristretto255.NewElement().SetCanonicalBytes(b)
	if err != nil {
		return nil, ErrInvalidElement
	}
	if e.Equal(ristretto255.NewIdentityElement()) == 1 {
		return nil, ErrInvalidElement
	}
	return e, nil
}

// generateProof is RFC 9497 §2.2.1 GenerateProof(k, A = G, B, C, D) with D =
// k·C, the composites computed with the key (ComputeCompositesFast): VOPRF
// passes (skS, pkS, blinded, evaluated), POPRF (t, tweakedKey, evaluated,
// blinded). The DSTs are the mode's.
func generateProof(ctx string, k *ristretto255.Scalar, b *ristretto255.Element, cs, ds []*ristretto255.Element, r *ristretto255.Scalar) []byte {
	weights := compositeWeights(ctx, b, cs, ds)
	m := ristretto255.NewElement().VarTimeMultiScalarMult(weights, cs)
	z := ristretto255.NewElement().ScalarMult(k, m)
	t2 := ristretto255.NewElement().ScalarBaseMult(r)
	t3 := ristretto255.NewElement().ScalarMult(r, m)
	c := challenge(ctx, b, m, z, t2, t3)
	// s = r - c·k
	s := ristretto255.NewScalar().Subtract(r, ristretto255.NewScalar().Multiply(c, k))
	proof := make([]byte, 0, ProofBytes)
	proof = append(proof, c.Bytes()...)
	return append(proof, s.Bytes()...)
}

// compositeWeights are the d_i of RFC 9497 §2.2.1 ComputeComposites.
func compositeWeights(ctx string, b *ristretto255.Element, cs, ds []*ristretto255.Element) []*ristretto255.Scalar {
	bm := b.Bytes()
	seedDST := []byte("Seed-" + ctx)
	h1 := sha512.New()
	h1.Write(u16(len(bm)))
	h1.Write(bm)
	h1.Write(u16(len(seedDST)))
	h1.Write(seedDST)
	seed := h1.Sum(nil)

	dst := []byte("HashToScalar-" + ctx)
	weights := make([]*ristretto255.Scalar, len(cs))
	for i := range cs {
		ci, di := cs[i].Bytes(), ds[i].Bytes()
		h2 := make([]byte, 0, 2+len(seed)+2+2+len(ci)+2+len(di)+9)
		h2 = appendU16(h2, len(seed))
		h2 = append(h2, seed...)
		h2 = appendU16(h2, i)
		h2 = appendU16(h2, len(ci))
		h2 = append(h2, ci...)
		h2 = appendU16(h2, len(di))
		h2 = append(h2, di...)
		h2 = append(h2, "Composite"...)
		weights[i] = hashToScalar(h2, dst)
	}
	return weights
}

func challenge(ctx string, b, m, z, t2, t3 *ristretto255.Element) *ristretto255.Scalar {
	in := make([]byte, 0, 5*(2+ElementBytes)+9)
	for _, e := range []*ristretto255.Element{b, m, z, t2, t3} {
		in = appendU16(in, ElementBytes)
		in = append(in, e.Bytes()...)
	}
	in = append(in, "Challenge"...)
	return hashToScalar(in, []byte("HashToScalar-"+ctx))
}

// finalizeHash is VOPRF Finalize's hash (RFC 9497 §3.3.2): I2OSP(len(input), 2)
// ‖ input ‖ I2OSP(len(element), 2) ‖ element ‖ "Finalize".
func finalizeHash(input, element []byte) []byte {
	h := sha512.New()
	h.Write(u16(len(input)))
	h.Write(input)
	h.Write(u16(len(element)))
	h.Write(element)
	h.Write([]byte("Finalize"))
	return h.Sum(nil)
}

// hashToGroup is RFC 9497 §4.1's HashToGroup under a mode's contextString:
// hash_to_ristretto255 (RFC 9380 Appendix B), i.e. expand_message_xmd(SHA-512,
// 64 bytes) and the RFC 9496 §4.3.4 one-way map.
func hashToGroup(ctx string, input []byte) *ristretto255.Element {
	u := expandMessageXMD(input, []byte("HashToGroup-"+ctx), 64)
	e, err := ristretto255.NewElement().SetUniformBytes(u)
	if err != nil {
		panic("introvoprf: SetUniformBytes refused 64 bytes")
	}
	return e
}

// hashToScalar is RFC 9497 §4.1's HashToScalar: expand_message_xmd to 64 bytes,
// reduced modulo the group order.
func hashToScalar(msg, dst []byte) *ristretto255.Scalar {
	u := expandMessageXMD(msg, dst, 64)
	s, err := ristretto255.NewScalar().SetUniformBytes(u)
	if err != nil {
		panic("introvoprf: SetUniformBytes refused 64 bytes")
	}
	return s
}

// expandMessageXMD is RFC 9380 §5.3.1 with SHA-512 (b_in_bytes 64, s_in_bytes
// 128). The callers ask for 64 bytes with DSTs under 255 bytes, so ell = 1 and
// no DST is ever hashed down; both bounds are still enforced.
func expandMessageXMD(msg, dst []byte, length int) []byte {
	const bInBytes, sInBytes = 64, 128
	ell := (length + bInBytes - 1) / bInBytes
	if ell > 255 || length > 0xffff || len(dst) > 255 {
		panic("introvoprf: expand_message_xmd parameters out of range")
	}
	dstPrime := append(append([]byte{}, dst...), byte(len(dst)))
	h := sha512.New()
	h.Write(make([]byte, sInBytes))
	h.Write(msg)
	h.Write(u16(length))
	h.Write([]byte{0})
	h.Write(dstPrime)
	b0 := h.Sum(nil)

	h.Reset()
	h.Write(b0)
	h.Write([]byte{1})
	h.Write(dstPrime)
	bi := h.Sum(nil)
	out := append([]byte{}, bi...)
	for i := 2; i <= ell; i++ {
		x := make([]byte, bInBytes)
		for j := range x {
			x[j] = b0[j] ^ bi[j]
		}
		h.Reset()
		h.Write(x)
		h.Write([]byte{byte(i)})
		h.Write(dstPrime)
		bi = h.Sum(nil)
		out = append(out, bi...)
	}
	return out[:length]
}

func u16(n int) []byte { return appendU16(nil, n) }

func appendU16(b []byte, n int) []byte {
	return binary.BigEndian.AppendUint16(b, uint16(n))
}
