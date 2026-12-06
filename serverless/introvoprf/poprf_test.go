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

// The token families' POPRF: tests/vectors/poprf.json.
// `rfc9497` is RFC 9497 Appendix A.1.3 verbatim, the gate; the rest was written
// by vectors_gen_test.go and is held by the Rust core over the voprf crate and by
// the Node addon with an @noble/curves server, so the three agree byte for byte.

type poprfToken struct {
	Name              string `json:"name"`
	Family            string `json:"family"`
	Seed              string `json:"seed"`
	Epoch             int64  `json:"epoch"`
	Info              string `json:"info"`
	PublicKey         string `json:"public_key"`
	KeyID             string `json:"key_id"`
	TweakedKey        string `json:"tweaked_key"`
	Nonce             string `json:"nonce"`
	Input             string `json:"input"`
	Blind             string `json:"blind"`
	Blinded           string `json:"blinded"`
	ProofRandomScalar string `json:"proof_random_scalar"`
	Evaluated         string `json:"evaluated"`
	Proof             string `json:"proof"`
	Y                 string `json:"y"`
	TokenHash         string `json:"token_hash"`
}

type poprfFileT struct {
	Suite struct {
		ContextString string `json:"context_string"`
	} `json:"suite"`
	Constants struct {
		IntroRootLabel      string `json:"intro_root_label"`
		LookupRootLabel     string `json:"lookup_root_label"`
		GlogWriteRootLabel  string `json:"glog_write_root_label"`
		GlogReadRootLabel   string `json:"glog_read_root_label"`
		IntroInfoPrefix     string `json:"intro_info_prefix"`
		LookupInfoPrefix    string `json:"lookup_info_prefix"`
		GlogWriteInfoPrefix string `json:"glog_write_info_prefix"`
		GlogReadInfoPrefix  string `json:"glog_read_info_prefix"`
		KeyIDBytes          int    `json:"key_id_bytes"`
		MaxBatch            int    `json:"max_batch"`
		TokenLabel          string `json:"token_label"`
		LookupTokenLabel    string `json:"lookup_token_label"`
		TokenInputBytes     int    `json:"token_input_bytes"`
		LookupInputBytes    int    `json:"lookup_token_input_bytes"`
	} `json:"constants"`
	RFC   rfcBlock `json:"rfc9497"`
	Roots []struct {
		Name      string `json:"name"`
		Seed      string `json:"seed"`
		Label     string `json:"label"`
		SK        string `json:"sk"`
		PublicKey string `json:"public_key"`
		KeyID     string `json:"key_id"`
	} `json:"roots"`
	Infos []struct {
		Family     string `json:"family"`
		Epoch      int64  `json:"epoch"`
		Info       string `json:"info"`
		TweakedKey string `json:"tweaked_key"`
	} `json:"infos"`
	Tokens []poprfToken `json:"tokens"`
	Batch  []struct {
		Name              string   `json:"name"`
		Family            string   `json:"family"`
		Seed              string   `json:"seed"`
		Epoch             int64    `json:"epoch"`
		N                 int      `json:"n"`
		Info              string   `json:"info"`
		PublicKey         string   `json:"public_key"`
		KeyID             string   `json:"key_id"`
		Nonces            []string `json:"nonces"`
		Inputs            []string `json:"inputs"`
		Blinds            []string `json:"blinds"`
		Blinded           []string `json:"blinded"`
		Evaluated         []string `json:"evaluated"`
		ProofRandomScalar string   `json:"proof_random_scalar"`
		Proof             string   `json:"proof"`
		Ys                []string `json:"ys"`
		TokenHashes       []string `json:"token_hashes"`
	} `json:"batch"`
	Refusals []struct {
		Name    string   `json:"name"`
		Op      string   `json:"op"`
		Seed    string   `json:"seed"`
		Label   string   `json:"label"`
		Info    string   `json:"info"`
		Blinded []string `json:"blinded"`
		Repeat  int      `json:"repeat"`
		Input   string   `json:"input"`
		Y       string   `json:"y"`
		Expect  string   `json:"expect"`
	} `json:"refusals"`
}

func loadPoprf(t *testing.T) poprfFileT {
	t.Helper()
	path := os.Getenv("POPRF_VECTORS")
	if path == "" {
		path = "../../tests/vectors/poprf.json"
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var f poprfFileT
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.RFC.Vectors) != 3 || len(f.Roots) < 2 || len(f.Tokens) < 4 || len(f.Batch) < 2 || len(f.Refusals) < 30 {
		t.Fatal("poprf.json lost its cases")
	}
	return f
}

// rootOf derives a family's root as the functions do.
func rootOf(t *testing.T, family string, seed []byte) RootKey {
	t.Helper()
	var k RootKey
	var err error
	switch family {
	case "intro":
		k, err = DeriveIntroRoot(seed)
	case "lookup":
		k, err = DeriveLookupRoot(seed)
	default:
		t.Fatalf("family %q", family)
	}
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func infoOf(t *testing.T, family string, epoch int64) []byte {
	t.Helper()
	if family == "lookup" {
		return LookupInfo(uint32(epoch))
	}
	return IntroInfo(uint32(epoch))
}

func inputOf(family string, epoch int64, nonce []byte) []byte {
	if family == "lookup" {
		return LookupTokenInput(uint32(epoch), nonce)
	}
	return TokenInput(uint32(epoch), nonce)
}

func TestPoprf_theSuiteAndLabelsAreTheFilesOwn(t *testing.T) {
	f := loadPoprf(t)
	eqHex(t, "contextString", []byte(poprfContext), f.Suite.ContextString)
	c := f.Constants
	if c.IntroRootLabel != IntroRootLabel || c.LookupRootLabel != LookupRootLabel ||
		c.GlogWriteRootLabel != GlogWriteRootLabel || c.GlogReadRootLabel != GlogReadRootLabel ||
		c.IntroInfoPrefix != IntroInfoPrefix || c.LookupInfoPrefix != LookupInfoPrefix ||
		c.GlogWriteInfoPrefix != GlogWriteInfoPrefix || c.GlogReadInfoPrefix != GlogReadInfoPrefix ||
		c.KeyIDBytes != KeyIDBytes || c.MaxBatch != MaxBatch || c.TokenLabel != TokenLabel ||
		c.LookupTokenLabel != LookupTokenLabel || c.TokenInputBytes != TokenInputBytes ||
		c.LookupInputBytes != LookupTokenInputBytes {
		t.Fatalf("constants differ from the file: %+v", c)
	}
}

// MUTATION: the mode byte, the "Info" framing, t⁻¹ (instead of t), the proof's
// argument order (C = evaluated, D = blinded) or the info in Finalize's hash,
// and the RFC's own values differ.
func TestPoprf_RFC9497AppendixA13Verbatim(t *testing.T) {
	f := loadPoprf(t)
	key, err := DeriveRootKeyWithInfo(h(t, f.RFC.Seed), h(t, f.RFC.KeyInfo))
	if err != nil {
		t.Fatal(err)
	}
	eqHex(t, "skSm", key.sk.Bytes(), f.RFC.SK)
	eqHex(t, "pkSm", key.PublicKey[:], f.RFC.PK)
	for _, v := range f.RFC.Vectors {
		info := h(t, v.Info)
		blinded := make([][]byte, len(v.Inputs))
		for i := range v.Inputs {
			blinded[i] = blindRef(t, poprfContext, h(t, v.Inputs[i]), h(t, v.Blinds[i]))
			eqHex(t, v.Name+" blinded", blinded[i], v.Blinded[i])
		}
		evaluated, proof, err := key.BlindEvaluateBatchDerand(blinded, info, h(t, v.ProofRandomScalar))
		if err != nil {
			t.Fatalf("%s: %v", v.Name, err)
		}
		for i := range evaluated {
			eqHex(t, v.Name+" evaluated", evaluated[i], v.Evaluated[i])
		}
		eqHex(t, v.Name+" proof", proof, v.Proof)
		tk, err := TweakedKey(key.PublicKey[:], info)
		if err != nil {
			t.Fatal(err)
		}
		tkE, _ := decodeElement(tk[:])
		if !verifyProofForTest(t, poprfContext, tkE, evaluated, blinded, proof) {
			t.Fatalf("%s: the RFC's proof does not verify against the tweaked key", v.Name)
		}
		for i := range v.Inputs {
			y, err := key.Evaluate(h(t, v.Inputs[i]), info)
			if err != nil {
				t.Fatal(err)
			}
			eqHex(t, v.Name+" output", y, v.Outputs[i])
		}
	}
}

func TestPoprf_rootsAndTweakedKeys(t *testing.T) {
	f := loadPoprf(t)
	for _, r := range f.Roots {
		k, err := DeriveRootKey(h(t, r.Seed), r.Label)
		if err != nil {
			t.Fatal(err)
		}
		eqHex(t, r.Name+" sk", k.sk.Bytes(), r.SK)
		eqHex(t, r.Name+" pk", k.PublicKey[:], r.PublicKey)
		if k.KeyID != r.KeyID || KeyID(k.PublicKey[:]) != r.KeyID || len(r.KeyID) != 2*KeyIDBytes {
			t.Fatalf("%s: key id %s, want %s", r.Name, k.KeyID, r.KeyID)
		}
		if got := rootOf(t, r.Name, h(t, r.Seed)); got.PublicKey != k.PublicKey {
			t.Fatalf("%s: the family's root is not DeriveRootKey(seed, its label)", r.Name)
		}
	}
	for _, in := range f.Infos {
		info := infoOf(t, in.Family, in.Epoch)
		if string(info) != in.Info {
			t.Fatalf("info %q, want %q", info, in.Info)
		}
		root := rootOf(t, in.Family, introTestSeed)
		tk, err := TweakedKey(root.PublicKey[:], info)
		if err != nil {
			t.Fatal(err)
		}
		eqHex(t, in.Info+" tweaked key", tk[:], in.TweakedKey)
		// The client's tweakedKey (pkS + m·G) is the server's t·G.
		tw, _ := root.tweak(info)
		eqHex(t, in.Info+" t·G", ristretto255.NewElement().ScalarBaseMult(tw).Bytes(), in.TweakedKey)
	}
}

// MUTATION: drop the u32be epoch from TokenInput or the info from the
// evaluation, and the tokens' inputs, outputs or spent keys differ.
func TestPoprf_tokensAndBatches(t *testing.T) {
	f := loadPoprf(t)
	for _, v := range f.Tokens {
		root := rootOf(t, v.Family, h(t, v.Seed))
		eqHex(t, v.Name+" public key", root.PublicKey[:], v.PublicKey)
		info := infoOf(t, v.Family, v.Epoch)
		if string(info) != v.Info || root.KeyID != v.KeyID {
			t.Fatalf("%s: info %q / key id %s", v.Name, info, root.KeyID)
		}
		input := inputOf(v.Family, v.Epoch, h(t, v.Nonce))
		eqHex(t, v.Name+" input", input, v.Input)
		if TokenHash(input) != v.TokenHash {
			t.Fatalf("%s: token hash", v.Name)
		}
		eqHex(t, v.Name+" blinded", blindRef(t, poprfContext, input, h(t, v.Blind)), v.Blinded)
		evaluated, proof, err := root.BlindEvaluateBatchDerand([][]byte{h(t, v.Blinded)}, info, h(t, v.ProofRandomScalar))
		if err != nil {
			t.Fatal(err)
		}
		eqHex(t, v.Name+" evaluated", evaluated[0], v.Evaluated)
		eqHex(t, v.Name+" proof", proof, v.Proof)
		ok, err := root.VerifyToken(input, info, h(t, v.Y))
		if err != nil || !ok {
			t.Fatalf("%s: the token does not redeem (%v)", v.Name, err)
		}
	}
	for _, v := range f.Batch {
		if len(v.Blinded) != v.N || len(v.Ys) != v.N {
			t.Fatalf("%s: %d blinded for n=%d", v.Name, len(v.Blinded), v.N)
		}
		root := rootOf(t, v.Family, h(t, v.Seed))
		info := infoOf(t, v.Family, v.Epoch)
		evaluated, proof, err := root.BlindEvaluateBatchDerand(hs(t, v.Blinded), info, h(t, v.ProofRandomScalar))
		if err != nil {
			t.Fatal(err)
		}
		for i := range evaluated {
			eqHex(t, v.Name+" evaluated", evaluated[i], v.Evaluated[i])
		}
		eqHex(t, v.Name+" proof", proof, v.Proof)
		for i := range v.Nonces {
			input := inputOf(v.Family, v.Epoch, h(t, v.Nonces[i]))
			eqHex(t, v.Name+" input", input, v.Inputs[i])
			if TokenHash(input) != v.TokenHashes[i] {
				t.Fatalf("%s: token hash %d", v.Name, i)
			}
			if ok, err := root.VerifyToken(input, info, h(t, v.Ys[i])); err != nil || !ok {
				t.Fatalf("%s: token %d does not redeem", v.Name, i)
			}
		}
	}
}

// MUTATION: one root for both families, or an info without the month, and a
// lookup token pays for an intro deposit or a month's token for the next.
func TestPoprf_familiesAndMonthsAreSeparate(t *testing.T) {
	f := loadPoprf(t)
	v := f.Tokens[0]
	intro, lookup := rootOf(t, "intro", introTestSeed), rootOf(t, "lookup", introTestSeed)
	if intro.PublicKey == lookup.PublicKey || intro.KeyID == lookup.KeyID {
		t.Fatal("the intro and lookup roots coincide")
	}
	input, y := h(t, v.Input), h(t, v.Y)
	if ok, _ := lookup.VerifyToken(input, IntroInfo(uint32(v.Epoch)), y); ok {
		t.Fatal("an intro token verifies under the lookup root")
	}
	if ok, _ := intro.VerifyToken(input, IntroInfo(uint32(v.Epoch)+1), y); ok {
		t.Fatal("a month's intro token verifies under the next month's info")
	}
	if ok, _ := intro.VerifyToken(input, LookupInfo(uint32(v.Epoch)), y); ok {
		t.Fatal("an intro token verifies under the lookup info")
	}
	// The VOPRF directory key and a POPRF root of the same seed and label differ.
	vk, _ := DeriveKeyWithInfo(introTestSeed, []byte(IntroRootLabel))
	if vk.PublicKey == intro.PublicKey {
		t.Fatal("DeriveKeyPair ignores the mode")
	}
}

func TestPoprf_refusalsByName(t *testing.T) {
	f := loadPoprf(t)
	seen := 0
	for _, r := range f.Refusals {
		switch r.Op {
		case "derive":
			seen++
			if _, err := DeriveRootKey(h(t, r.Seed), r.Label); !errors.Is(err, ErrInvalidSeed) {
				t.Fatalf("%s: %v", r.Name, err)
			}
		case "blind_evaluate":
			seen++
			root, err := DeriveRootKey(h(t, r.Seed), r.Label)
			if err != nil {
				t.Fatal(err)
			}
			blinded := hs(t, r.Blinded)
			for len(blinded) < r.Repeat {
				blinded = append(blinded, blinded[0])
			}
			_, _, err = root.BlindEvaluateBatch(blinded, []byte(r.Info))
			want := map[string]error{"invalid_element": ErrInvalidElement, "invalid_input": ErrInvalidInput}[r.Expect]
			if !errors.Is(err, want) {
				t.Fatalf("%s: got %v, want %v", r.Name, err, want)
			}
		case "redeem":
			seen++
			root, err := DeriveRootKey(h(t, r.Seed), r.Label)
			if err != nil {
				t.Fatal(err)
			}
			ok, err := root.VerifyToken(h(t, r.Input), []byte(r.Info), h(t, r.Y))
			if err != nil {
				t.Fatalf("%s: %v", r.Name, err)
			}
			if ok != (r.Expect == "ok") {
				t.Fatalf("%s: redeemed=%v, want %s", r.Name, ok, r.Expect)
			}
		}
	}
	if seen < 18 {
		t.Fatalf("only %d server-side refusals read: the file lost its cases", seen)
	}
}

// The live proof is random; it must still verify against the client's tweaked
// key, and only for the info it was made under.
func TestPoprf_liveBatchProofVerifies(t *testing.T) {
	f := loadPoprf(t)
	v := f.Batch[0]
	root := rootOf(t, v.Family, h(t, v.Seed))
	info := infoOf(t, v.Family, v.Epoch)
	evaluated, proof, err := root.BlindEvaluateBatch(hs(t, v.Blinded), info)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(proof, h(t, v.Proof)) {
		t.Fatal("the live proof reused the vectors' randomness")
	}
	tk, _ := TweakedKey(root.PublicKey[:], info)
	tkE, _ := decodeElement(tk[:])
	if !verifyProofForTest(t, poprfContext, tkE, evaluated, hs(t, v.Blinded), proof) {
		t.Fatal("the live proof does not verify")
	}
	other, _ := TweakedKey(root.PublicKey[:], IntroInfo(uint32(v.Epoch)+1))
	otherE, _ := decodeElement(other[:])
	if verifyProofForTest(t, poprfContext, otherE, evaluated, hs(t, v.Blinded), proof) {
		t.Fatal("the proof verifies under another month's tweaked key")
	}
	proof[0] ^= 1
	if verifyProofForTest(t, poprfContext, tkE, evaluated, hs(t, v.Blinded), proof) {
		t.Fatal("an altered proof verifies")
	}
}

func TestPoprf_shapes(t *testing.T) {
	var zero RootKey
	if _, err := zero.Evaluate([]byte{1}, []byte("i")); !errors.Is(err, ErrInvalidSeed) {
		t.Fatalf("an underived root evaluated: %v", err)
	}
	if _, _, err := zero.BlindEvaluateBatch([][]byte{hashToGroup(poprfContext, []byte{1}).Bytes()}, []byte("i")); !errors.Is(err, ErrInvalidSeed) {
		t.Fatalf("an underived root evaluated a batch: %v", err)
	}
	root, _ := DeriveIntroRoot(introTestSeed)
	if _, err := root.Evaluate(nil, IntroInfo(202611)); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty input: %v", err)
	}
	if _, err := root.Evaluate([]byte{1}, make([]byte, 0x10000)); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("an info that cannot be framed: %v", err)
	}
	if _, err := TweakedKey(make([]byte, 32), IntroInfo(202611)); !errors.Is(err, ErrInvalidElement) {
		t.Fatalf("an identity public key: %v", err)
	}
	if _, err := DeriveRootKey(introTestSeed[:31], IntroRootLabel); !errors.Is(err, ErrInvalidSeed) {
		t.Fatalf("a short seed: %v", err)
	}
	if string(IntroInfo(202611)) != "anchat-intro-key-v1:202611" || string(LookupInfo(202701)) != "anchat-lookup-key-v1:202701" {
		t.Fatal("the infos are not the protocol's")
	}
	if got := KeyID(bytes.Repeat([]byte{0}, 32)); got != "66687aadf862bd77" {
		t.Fatalf("KeyID of 32 zero bytes: %s", got)
	}
	if _, err := hex.DecodeString(root.KeyID); err != nil || len(root.KeyID) != 16 {
		t.Fatalf("key id %q", root.KeyID)
	}
}

func BenchmarkPoprfEvaluate(b *testing.B) {
	root, _ := DeriveIntroRoot(bytes.Repeat([]byte{7}, 32))
	input := TokenInput(202611, bytes.Repeat([]byte{1}, 32))
	info := IntroInfo(202611)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := root.Evaluate(input, info); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkPoprfDeriveRoot(b *testing.B) {
	seed := bytes.Repeat([]byte{7}, 32)
	for i := 0; i < b.N; i++ {
		if _, err := DeriveIntroRoot(seed); err != nil {
			b.Fatal(err)
		}
	}
}

func benchPoprfBatch(b *testing.B, n int) {
	root, _ := DeriveIntroRoot(bytes.Repeat([]byte{7}, 32))
	blinded := make([][]byte, n)
	for i := range blinded {
		blinded[i] = hashToGroup(poprfContext, []byte{byte(i), 1}).Bytes()
	}
	info := IntroInfo(202611)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, err := root.BlindEvaluateBatch(blinded, info); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkPoprfBlindEvaluateBatch20(b *testing.B) { benchPoprfBatch(b, 20) }
func BenchmarkPoprfBlindEvaluateBatch60(b *testing.B) { benchPoprfBatch(b, 60) }
