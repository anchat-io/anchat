package introvoprf

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"testing"

	"github.com/gtank/ristretto255"
)

// The VOPRF contract is tests/vectors/voprf.json: RFC 9497 Appendix A.1.2
// verbatim (the directory key's construction, directory.go) and refusals written
// by an implementation outside this package. The POPRF of the token families is
// poprf_test.go's (tests/vectors/poprf.json).

type rfcVector struct {
	Name              string   `json:"name"`
	Inputs            []string `json:"inputs"`
	Info              string   `json:"info"`
	Blinds            []string `json:"blinds"`
	Blinded           []string `json:"blinded"`
	Evaluated         []string `json:"evaluated"`
	Proof             string   `json:"proof"`
	ProofRandomScalar string   `json:"proof_random_scalar"`
	Outputs           []string `json:"outputs"`
}

type rfcBlock struct {
	Seed    string      `json:"seed"`
	KeyInfo string      `json:"key_info"`
	SK      string      `json:"sk"`
	PK      string      `json:"pk"`
	Vectors []rfcVector `json:"vectors"`
}

type vectorFile struct {
	Suite struct {
		ContextString string `json:"context_string"`
	} `json:"suite"`
	Constants struct {
		MaxBatch int `json:"max_batch"`
	} `json:"constants"`
	RFC      rfcBlock `json:"rfc9497"`
	Refusals []struct {
		Name    string   `json:"name"`
		Op      string   `json:"op"`
		Seed    string   `json:"seed"`
		KeyInfo string   `json:"key_info"`
		Blinded []string `json:"blinded"`
		Repeat  int      `json:"repeat"`
		Expect  string   `json:"expect"`
	} `json:"refusals"`
}

func load(t *testing.T) vectorFile {
	t.Helper()
	// VOPRF_VECTORS: where a TinyGo build of these tests, run under a WASI
	// runtime with its own mounts, finds the file.
	path := os.Getenv("VOPRF_VECTORS")
	if path == "" {
		path = "../../tests/vectors/voprf.json"
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var f vectorFile
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	return f
}

func h(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("bad hex %q: %v", s, err)
	}
	return b
}

func hs(t *testing.T, ss []string) [][]byte {
	out := make([][]byte, len(ss))
	for i, s := range ss {
		out[i] = h(t, s)
	}
	return out
}

func eqHex(t *testing.T, what string, got []byte, want string) {
	t.Helper()
	if hex.EncodeToString(got) != want {
		t.Fatalf("%s: got %x, want %s", what, got, want)
	}
}

// blindRef blinds as a client does under a mode's contextString, to rebuild the
// RFC's blinded elements from its inputs and blinds: the RFC states them, and
// the server side must reach the same elements from the same hash-to-group.
func blindRef(t *testing.T, ctx string, input, blind []byte) []byte {
	t.Helper()
	b, err := ristretto255.NewScalar().SetCanonicalBytes(blind)
	if err != nil {
		t.Fatal(err)
	}
	return ristretto255.NewElement().ScalarMult(b, hashToGroup(ctx, input)).Bytes()
}

func TestTheSuiteIsTheOneTheFileNames(t *testing.T) {
	f := load(t)
	eqHex(t, "contextString", []byte(voprfContext), f.Suite.ContextString)
	if f.Constants.MaxBatch != MaxBatch {
		t.Fatalf("constants differ from the file: %+v", f.Constants)
	}
}

// MUTATION: change contextString's mode byte, the composite or challenge
// framing, or ComputeCompositesFast's weights, and the RFC's own proofs differ.
func TestRFC9497AppendixA12Verbatim(t *testing.T) {
	f := load(t)
	key, err := DeriveKeyWithInfo(h(t, f.RFC.Seed), h(t, f.RFC.KeyInfo))
	if err != nil {
		t.Fatal(err)
	}
	eqHex(t, "skSm", key.sk.Bytes(), f.RFC.SK)
	eqHex(t, "pkSm", key.PublicKey[:], f.RFC.PK)
	for _, v := range f.RFC.Vectors {
		blinded := make([][]byte, len(v.Inputs))
		for i := range v.Inputs {
			blinded[i] = blindRef(t, voprfContext, h(t, v.Inputs[i]), h(t, v.Blinds[i]))
			eqHex(t, v.Name+" blinded", blinded[i], v.Blinded[i])
		}
		evaluated, proof, err := key.BlindEvaluateBatchDerand(blinded, h(t, v.ProofRandomScalar))
		if err != nil {
			t.Fatalf("%s: %v", v.Name, err)
		}
		for i := range evaluated {
			eqHex(t, v.Name+" evaluated", evaluated[i], v.Evaluated[i])
		}
		eqHex(t, v.Name+" proof", proof, v.Proof)
		for i := range v.Inputs {
			y, err := key.Evaluate(h(t, v.Inputs[i]))
			if err != nil {
				t.Fatal(err)
			}
			eqHex(t, v.Name+" output", y, v.Outputs[i])
		}
	}
}

// MUTATION: let decodeElement accept the identity or skip SetCanonicalBytes,
// or drop the batch bounds, and a refusal becomes an answer.
func TestRefusalsByName(t *testing.T) {
	f := load(t)
	seen := 0
	for _, r := range f.Refusals {
		if r.Op != "blind_evaluate" {
			continue
		}
		seen++
		key, err := DeriveKeyWithInfo(h(t, r.Seed), h(t, r.KeyInfo))
		if err != nil {
			t.Fatal(err)
		}
		blinded := hs(t, r.Blinded)
		for len(blinded) < r.Repeat {
			blinded = append(blinded, blinded[0])
		}
		_, _, err = key.BlindEvaluateBatch(blinded)
		want := map[string]error{"invalid_element": ErrInvalidElement, "invalid_input": ErrInvalidInput}[r.Expect]
		if !errors.Is(err, want) {
			t.Fatalf("%s: got %v, want %v", r.Name, err, want)
		}
	}
	if seen < 9 {
		t.Fatalf("only %d server-side refusals read: the file lost its cases", seen)
	}
}

// The live proof is random; it must still be a proof the client accepts. The
// check is the RFC's VerifyProof, written here over the same primitives (the
// client's own is the Rust core's, held to the same vectors).
func TestLiveBatchProofVerifies(t *testing.T) {
	f := load(t)
	v := f.RFC.Vectors[2]
	key, _ := DeriveKeyWithInfo(h(t, f.RFC.Seed), h(t, f.RFC.KeyInfo))
	evaluated, proof, err := key.BlindEvaluateBatch(hs(t, v.Blinded))
	if err != nil {
		t.Fatal(err)
	}
	for i := range evaluated {
		eqHex(t, "live evaluated", evaluated[i], v.Evaluated[i])
	}
	if bytes.Equal(proof, h(t, v.Proof)) {
		t.Fatal("the live proof reused the vectors' randomness")
	}
	// VOPRF: B = pkS, C = blinded, D = evaluated.
	if !verifyProofForTest(t, voprfContext, key.pk, hs(t, v.Blinded), evaluated, proof) {
		t.Fatal("the live proof does not verify")
	}
	proof[0] ^= 1
	if verifyProofForTest(t, voprfContext, key.pk, hs(t, v.Blinded), evaluated, proof) {
		t.Fatal("an altered proof verifies")
	}
}

// verifyProofForTest is RFC 9497 §2.2.2 VerifyProof(A = G, B, C, D, proof).
func verifyProofForTest(t *testing.T, ctx string, b *ristretto255.Element, cBytes, dBytes [][]byte, proof []byte) bool {
	t.Helper()
	cs := make([]*ristretto255.Element, len(cBytes))
	ds := make([]*ristretto255.Element, len(cBytes))
	for i := range cBytes {
		cs[i], _ = decodeElement(cBytes[i])
		ds[i], _ = decodeElement(dBytes[i])
	}
	weights := compositeWeights(ctx, b, cs, ds)
	m := ristretto255.NewElement().VarTimeMultiScalarMult(weights, cs)
	z := ristretto255.NewElement().VarTimeMultiScalarMult(weights, ds)
	c, err1 := ristretto255.NewScalar().SetCanonicalBytes(proof[:32])
	s, err2 := ristretto255.NewScalar().SetCanonicalBytes(proof[32:])
	if err1 != nil || err2 != nil {
		return false
	}
	t2 := ristretto255.NewElement().VarTimeMultiScalarMult([]*ristretto255.Scalar{s, c}, []*ristretto255.Element{ristretto255.NewGeneratorElement(), b})
	t3 := ristretto255.NewElement().VarTimeMultiScalarMult([]*ristretto255.Scalar{s, c}, []*ristretto255.Element{m, z})
	return challenge(ctx, b, m, z, t2, t3).Equal(c) == 1
}

func TestSeedHexAndShapes(t *testing.T) {
	if _, err := ParseSeedHex("zz" + string(bytes.Repeat([]byte("0"), 62))); !errors.Is(err, ErrInvalidSeed) {
		t.Fatalf("non-hex seed: %v", err)
	}
	if _, err := ParseSeedHex("00"); !errors.Is(err, ErrInvalidSeed) {
		t.Fatalf("short seed: %v", err)
	}
	seed, err := ParseSeedHex(hex.EncodeToString(bytes.Repeat([]byte{7}, 32)))
	if err != nil || len(seed) != SeedBytes {
		t.Fatalf("good seed: %v", err)
	}
	var zero Key
	if _, err := zero.Evaluate([]byte{1}); !errors.Is(err, ErrInvalidSeed) {
		t.Fatalf("an underived key evaluated: %v", err)
	}
	key, _ := DeriveKeyWithInfo(seed, []byte("x"))
	if _, err := key.Evaluate(nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty input: %v", err)
	}
	defer func() {
		if recover() == nil {
			t.Fatal("TokenInput took a 31-byte nonce")
		}
	}()
	TokenInput(202611, make([]byte, 31))
}

func benchBatch(b *testing.B, n int) {
	key, _ := DeriveKeyWithInfo(bytes.Repeat([]byte{7}, 32), []byte(DirectoryKeyInfo))
	blinded := make([][]byte, n)
	for i := range blinded {
		blinded[i] = hashToGroup(voprfContext, []byte{byte(i), 1}).Bytes()
	}
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, err := key.BlindEvaluateBatch(blinded); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkVoprfBlindEvaluateBatch2(b *testing.B) { benchBatch(b, 2) }
