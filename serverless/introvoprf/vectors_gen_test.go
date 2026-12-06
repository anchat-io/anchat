package introvoprf

import (
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"strconv"
	"testing"

	"github.com/gtank/ristretto255"
)

// WRITES tests/vectors/poprf.json and the token half of
// tests/vectors/glog-voprf.json, only when INTROVOPRF_WRITE_VECTORS=1:
//
//	cd serverless/introvoprf && INTROVOPRF_WRITE_VECTORS=1 go test -run TestWritePoprfVectors .
//
// The client half here (blind, unblind, finalize) is written out over the
// package's primitives and checked against the server's own Evaluate before a
// value is written; the files are then held by this package's tests, by the
// Rust core over the `voprf` crate (native/crypto-core/tests/poprf_vectors.rs)
// and by the Node addon with the @noble/curves server of tests/helpers
// (tests/specs/intro-token.test.ts, glog-token.test.ts), so the three
// implementations agree byte for byte. The `rfc9497` block is RFC 9497
// Appendix A.1.3 copied verbatim, never computed.
//
// Every nonce, blind and proof scalar is derived from its vector's name
// (SHA-512 of "anchat-poprf-vector:" ‖ what ‖ name), so a rerun writes the same
// files.

func TestWritePoprfVectors(t *testing.T) {
	if os.Getenv("INTROVOPRF_WRITE_VECTORS") != "1" {
		t.Skip("set INTROVOPRF_WRITE_VECTORS=1 to write the vectors")
	}
	writeJSON(t, "../../tests/vectors/poprf.json", poprfFile(t))
	writeGlogTokens(t, "../../tests/vectors/glog-voprf.json")
}

// introTestSeed is the TEST seed of the intro and lookup vectors (the one
// voprf.json used): never a namespace's.
var introTestSeed, _ = hex.DecodeString("005eef3b28cab7dae0ff72276a9e037456689f68945d3aa0f066943d7a0a8945")

func vecScalar(what, name string) *ristretto255.Scalar {
	sum := sha512.Sum512([]byte("anchat-poprf-vector:" + what + ":" + name))
	s, err := ristretto255.NewScalar().SetUniformBytes(sum[:])
	if err != nil {
		panic(err)
	}
	return s
}

func vecNonce(name string) []byte {
	sum := sha256.Sum256([]byte("anchat-poprf-vector:nonce:" + name))
	return sum[:]
}

type round struct {
	nonces, inputs, blinds, blinded, evaluated, ys, hashes []string
	proof, r                                               string
}

// clientRound blinds inputs, has the root evaluate them under info, unblinds
// and finalizes, and checks every y against the server's own Evaluate.
func clientRound(t *testing.T, name string, root RootKey, info []byte, inputs [][]byte, hash func([]byte) string, nonces [][]byte) round {
	t.Helper()
	var out round
	blinded := make([][]byte, len(inputs))
	blinds := make([]*ristretto255.Scalar, len(inputs))
	for i, x := range inputs {
		blinds[i] = vecScalar("blind", name+"#"+strconv.Itoa(i))
		blinded[i] = ristretto255.NewElement().ScalarMult(blinds[i], hashToGroup(poprfContext, x)).Bytes()
		out.inputs = append(out.inputs, hex.EncodeToString(x))
		out.blinds = append(out.blinds, hex.EncodeToString(blinds[i].Bytes()))
		out.blinded = append(out.blinded, hex.EncodeToString(blinded[i]))
		out.hashes = append(out.hashes, hash(x))
		if nonces != nil {
			out.nonces = append(out.nonces, hex.EncodeToString(nonces[i]))
		}
	}
	r := vecScalar("proof", name)
	evaluated, proof, err := root.BlindEvaluateBatchDerand(blinded, info, r.Bytes())
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	out.proof, out.r = hex.EncodeToString(proof), hex.EncodeToString(r.Bytes())
	for i, e := range evaluated {
		out.evaluated = append(out.evaluated, hex.EncodeToString(e))
		el, err := decodeElement(e)
		if err != nil {
			t.Fatal(err)
		}
		n := ristretto255.NewElement().ScalarMult(ristretto255.NewScalar().Invert(blinds[i]), el)
		y := poprfFinalizeHash(inputs[i], info, n.Bytes())
		want, err := root.Evaluate(inputs[i], info)
		if err != nil || hex.EncodeToString(y) != hex.EncodeToString(want) {
			t.Fatalf("%s: the client's finalize is not the server's evaluate", name)
		}
		out.ys = append(out.ys, hex.EncodeToString(y))
	}
	return out
}

func tweakedHex(t *testing.T, root RootKey, info []byte) string {
	t.Helper()
	tk, err := TweakedKey(root.PublicKey[:], info)
	if err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(tk[:])
}

type family struct {
	name   string
	seed   []byte
	root   RootKey
	info   func(epoch int64) []byte
	input  func(epoch int64, nonce []byte) []byte
	hash   func(epoch int64, input []byte) string
	prefix string
}

func families(t *testing.T) map[string]family {
	t.Helper()
	intro, err := DeriveIntroRoot(introTestSeed)
	if err != nil {
		t.Fatal(err)
	}
	lookup, _ := DeriveLookupRoot(introTestSeed)
	gw, _ := DeriveGlogRoot(glogTestSeed, GlogWrite)
	gr, _ := DeriveGlogRoot(glogTestSeed, GlogRead)
	return map[string]family{
		"intro": {"intro", introTestSeed, intro,
			func(e int64) []byte { return IntroInfo(uint32(e)) },
			func(e int64, n []byte) []byte { return TokenInput(uint32(e), n) },
			func(_ int64, x []byte) string { return TokenHash(x) }, IntroRootLabel},
		"lookup": {"lookup", introTestSeed, lookup,
			func(e int64) []byte { return LookupInfo(uint32(e)) },
			func(e int64, n []byte) []byte { return LookupTokenInput(uint32(e), n) },
			func(_ int64, x []byte) string { return TokenHash(x) }, LookupRootLabel},
		"glog-write": {"glog-write", glogTestSeed, gw,
			func(d int64) []byte { return GlogInfo(GlogWrite, d) },
			func(_ int64, n []byte) []byte { return GlogTokenInput(GlogWrite, n) },
			GlogSpentHash, GlogWriteRootLabel},
		"glog-read": {"glog-read", glogTestSeed, gr,
			func(d int64) []byte { return GlogInfo(GlogRead, d) },
			func(_ int64, n []byte) []byte { return GlogTokenInput(GlogRead, n) },
			GlogSpentHash, GlogReadRootLabel},
	}
}

func tokenVector(t *testing.T, f family, name string, epoch int64) map[string]interface{} {
	t.Helper()
	nonce := vecNonce(name)
	info := f.info(epoch)
	x := f.input(epoch, nonce)
	r := clientRound(t, name, f.root, info, [][]byte{x}, func(x []byte) string { return f.hash(epoch, x) }, [][]byte{nonce})
	return map[string]interface{}{
		"name": name, "family": f.name, "seed": hex.EncodeToString(f.seed), "epoch": epoch,
		"info": string(info), "public_key": hex.EncodeToString(f.root.PublicKey[:]), "key_id": f.root.KeyID,
		"tweaked_key": tweakedHex(t, f.root, info), "nonce": r.nonces[0], "input": r.inputs[0],
		"blind": r.blinds[0], "blinded": r.blinded[0], "proof_random_scalar": r.r,
		"evaluated": r.evaluated[0], "proof": r.proof, "y": r.ys[0], "token_hash": r.hashes[0],
	}
}

func batchVector(t *testing.T, f family, name string, epoch int64, n int) map[string]interface{} {
	t.Helper()
	nonces := make([][]byte, n)
	inputs := make([][]byte, n)
	for i := range nonces {
		nonces[i] = vecNonce(name + "#" + strconv.Itoa(i))
		inputs[i] = f.input(epoch, nonces[i])
	}
	info := f.info(epoch)
	r := clientRound(t, name, f.root, info, inputs, func(x []byte) string { return f.hash(epoch, x) }, nonces)
	return map[string]interface{}{
		"name": name, "family": f.name, "seed": hex.EncodeToString(f.seed), "epoch": epoch, "n": n,
		"info": string(info), "public_key": hex.EncodeToString(f.root.PublicKey[:]), "key_id": f.root.KeyID,
		"nonces": r.nonces, "inputs": r.inputs, "blinds": r.blinds, "blinded": r.blinded,
		"evaluated": r.evaluated, "proof_random_scalar": r.r, "proof": r.proof, "ys": r.ys, "token_hashes": r.hashes,
	}
}

func flip(hexs string, at int) string {
	b, _ := hex.DecodeString(hexs)
	b[at] ^= 1
	return hex.EncodeToString(b)
}

func poprfFile(t *testing.T) map[string]interface{} {
	fams := families(t)
	intro := fams["intro"]
	roots := []map[string]interface{}{}
	for _, name := range []string{"intro", "lookup"} {
		f := fams[name]
		roots = append(roots, map[string]interface{}{
			"name": name, "seed": hex.EncodeToString(f.seed), "label": f.prefix,
			"sk": hex.EncodeToString(f.root.sk.Bytes()), "public_key": hex.EncodeToString(f.root.PublicKey[:]),
			"key_id": f.root.KeyID,
		})
	}
	infos := []map[string]interface{}{}
	for _, c := range []struct {
		fam   string
		epoch int64
	}{{"intro", 202611}, {"intro", 202612}, {"intro", 202701}, {"lookup", 202611}, {"lookup", 202612}} {
		f := fams[c.fam]
		info := f.info(c.epoch)
		infos = append(infos, map[string]interface{}{
			"family": c.fam, "epoch": c.epoch, "info": string(info), "tweaked_key": tweakedHex(t, f.root, info),
		})
	}
	tokens := []interface{}{
		tokenVector(t, intro, "an intro token of November 2026", 202611),
		tokenVector(t, intro, "an intro token of December 2026", 202612),
		tokenVector(t, fams["lookup"], "a lookup token of November 2026", 202611),
		tokenVector(t, fams["lookup"], "a lookup token of January 2027", 202701),
	}
	batches := []interface{}{
		batchVector(t, intro, "intro batch of 20, November 2026", 202611, 20),
		batchVector(t, fams["lookup"], "lookup batch of 50, November 2026", 202611, 50),
	}
	base := tokens[0].(map[string]interface{})
	b2 := batches[0].(map[string]interface{})
	s := func(m map[string]interface{}, k string) string { return m[k].(string) }
	ss := func(m map[string]interface{}, k string) []string { return m[k].([]string) }
	otherSeed := make([]byte, 32)
	copy(otherSeed, introTestSeed)
	otherSeed[0] ^= 0xff
	otherRoot, _ := DeriveIntroRoot(otherSeed)
	nonCanonicalS := s(base, "proof")[:64] + "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010"
	finalize := func(name, expect string, mut func(m map[string]interface{})) map[string]interface{} {
		m := map[string]interface{}{
			"name": name, "op": "finalize", "public_key": s(b2, "public_key"), "info": s(b2, "info"),
			"inputs": ss(b2, "inputs")[:2], "blinds": ss(b2, "blinds")[:2], "blinded": ss(b2, "blinded")[:2],
			"evaluated": ss(b2, "evaluated")[:2], "proof": s(b2, "proof"), "expect": expect,
		}
		mut(m)
		return m
	}
	// A two-element batch of its own, so the refusals finalize a whole batch.
	two := batchVector(t, intro, "intro batch of 2 for the refusals", 202611, 2)
	b2 = two
	refusals := []interface{}{
		map[string]interface{}{"name": "seed of 31 bytes", "op": "derive", "seed": hex.EncodeToString(introTestSeed[:31]), "label": IntroRootLabel, "expect": "invalid_seed"},
		map[string]interface{}{"name": "seed of 33 bytes", "op": "derive", "seed": hex.EncodeToString(append(append([]byte{}, introTestSeed...), 0)), "label": IntroRootLabel, "expect": "invalid_seed"},
		map[string]interface{}{"name": "blind zero", "op": "blind", "input": s(base, "input"), "info": s(base, "info"), "public_key": s(base, "public_key"), "blind": hex.EncodeToString(make([]byte, 32)), "expect": "invalid_input"},
		map[string]interface{}{"name": "blind equal to the group order", "op": "blind", "input": s(base, "input"), "info": s(base, "info"), "public_key": s(base, "public_key"), "blind": "edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010", "expect": "invalid_input"},
		map[string]interface{}{"name": "empty input", "op": "blind", "input": "", "info": s(base, "info"), "public_key": s(base, "public_key"), "blind": s(base, "blind"), "expect": "invalid_input"},
		map[string]interface{}{"name": "blind under an identity public key", "op": "blind", "input": s(base, "input"), "info": s(base, "info"), "public_key": hex.EncodeToString(make([]byte, 32)), "blind": s(base, "blind"), "expect": "invalid_input"},
		map[string]interface{}{"name": "blind under a non-canonical public key", "op": "blind", "input": s(base, "input"), "info": s(base, "info"), "public_key": "f3ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", "blind": s(base, "blind"), "expect": "invalid_input"},
	}
	good := s(base, "blinded")
	for _, bad := range []struct{ name, el string }{
		{"blinded identity", ""},
		{"blinded: non-canonical field encoding", "f3ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"},
		{"blinded: negative field element", "0100000000000000000000000000000000000000000000000000000000000000"},
		{"blinded: nonsquare x^2", "26948d35ca62e643e26a83177332e6b6afeb9d08e4268b650f1f5bbd8d81d371"},
		{"blinded: negative xy", "3eb858e78f5a7254d8c9731174a94f76755fd3941c0ac93735c07ba14579630e"},
		{"blinded: s = -1", "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"},
		{"blinded of 31 bytes", good[:62]},
	} {
		blinded := []string{good, bad.el}
		if bad.el == "" {
			blinded = []string{hex.EncodeToString(make([]byte, 32))}
		}
		refusals = append(refusals, map[string]interface{}{"name": bad.name, "op": "blind_evaluate", "seed": hex.EncodeToString(introTestSeed), "label": IntroRootLabel, "info": s(base, "info"), "blinded": blinded, "expect": "invalid_element"})
	}
	refusals = append(refusals,
		map[string]interface{}{"name": "empty batch", "op": "blind_evaluate", "seed": hex.EncodeToString(introTestSeed), "label": IntroRootLabel, "info": s(base, "info"), "blinded": []string{}, "expect": "invalid_input"},
		map[string]interface{}{"name": "batch of 65", "op": "blind_evaluate", "seed": hex.EncodeToString(introTestSeed), "label": IntroRootLabel, "info": s(base, "info"), "blinded": []string{good}, "repeat": 65, "expect": "invalid_input"},
	)
	nextInfo := string(IntroInfo(202612))
	refusals = append(refusals,
		finalize("finalize: the base case opens", "ok", func(m map[string]interface{}) { m["outputs"] = ss(two, "ys") }),
		finalize("finalize: proof c altered", "proof_invalid", func(m map[string]interface{}) { m["proof"] = flip(s(two, "proof"), 0) }),
		finalize("finalize: proof s altered", "proof_invalid", func(m map[string]interface{}) { m["proof"] = flip(s(two, "proof"), 32) }),
		finalize("finalize: under the next month's info", "proof_invalid", func(m map[string]interface{}) { m["info"] = nextInfo }),
		finalize("finalize: under the lookup root", "proof_invalid", func(m map[string]interface{}) {
			lk := fams["lookup"].root.PublicKey
			m["public_key"] = hex.EncodeToString(lk[:])
		}),
		finalize("finalize: another seed's root", "proof_invalid", func(m map[string]interface{}) {
			m["public_key"] = hex.EncodeToString(otherRoot.PublicKey[:])
		}),
		finalize("finalize: evaluated elements swapped", "proof_invalid", func(m map[string]interface{}) {
			e := ss(two, "evaluated")
			m["evaluated"] = []string{e[1], e[0]}
		}),
		finalize("finalize: proof s not canonical", "answer_malformed", func(m map[string]interface{}) { m["proof"] = nonCanonicalS }),
		finalize("finalize: proof of 63 bytes", "answer_malformed", func(m map[string]interface{}) { m["proof"] = s(two, "proof")[:126] }),
		finalize("finalize: evaluated identity", "answer_malformed", func(m map[string]interface{}) {
			m["evaluated"] = []string{ss(two, "evaluated")[0], hex.EncodeToString(make([]byte, 32))}
		}),
		finalize("finalize: evaluated not canonical", "answer_malformed", func(m map[string]interface{}) {
			m["evaluated"] = []string{ss(two, "evaluated")[0], "f3ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"}
		}),
		finalize("finalize: one evaluated element short", "answer_malformed", func(m map[string]interface{}) {
			m["evaluated"] = ss(two, "evaluated")[:1]
		}),
		finalize("finalize: blinded element not the input's", "invalid_input", func(m map[string]interface{}) {
			b := ss(two, "blinded")
			m["blinded"] = []string{b[1], b[0]}
		}),
		finalize("finalize: public key not canonical", "invalid_input", func(m map[string]interface{}) {
			m["public_key"] = "f3ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f"
		}),
	)
	redeem := func(name, expect string, mut func(m map[string]interface{})) map[string]interface{} {
		m := map[string]interface{}{"name": name, "op": "redeem", "seed": hex.EncodeToString(introTestSeed), "label": IntroRootLabel,
			"input": s(base, "input"), "info": s(base, "info"), "y": s(base, "y"), "expect": expect}
		mut(m)
		return m
	}
	refusals = append(refusals,
		redeem("redeem: the token", "ok", func(map[string]interface{}) {}),
		redeem("redeem: y altered", "mismatch", func(m map[string]interface{}) { m["y"] = flip(s(base, "y"), 5) }),
		redeem("redeem: input altered", "mismatch", func(m map[string]interface{}) { m["input"] = flip(s(base, "input"), 40) }),
		redeem("redeem: under the next month's info", "mismatch", func(m map[string]interface{}) { m["info"] = nextInfo }),
		redeem("redeem: under the lookup root", "mismatch", func(m map[string]interface{}) { m["label"] = LookupRootLabel }),
		redeem("redeem: another seed", "mismatch", func(m map[string]interface{}) { m["seed"] = hex.EncodeToString(otherSeed) }),
		redeem("redeem: y of 32 bytes", "mismatch", func(m map[string]interface{}) { m["y"] = s(base, "y")[:64] }),
	)

	return map[string]interface{}{
		"description": "The blind tokens' POPRF: RFC 9497 POPRF mode (0x02), ristretto255-SHA512. " +
			"One root key per label, DeriveKeyPair(seed, root label); the epoch is the POPRF info. `rfc9497` is RFC 9497 Appendix A.1.3 verbatim. " +
			"The rest was written by serverless/introvoprf (vectors_gen_test.go, INTROVOPRF_WRITE_VECTORS=1) over TEST seeds, never a namespace's, " +
			"and is held by introvoprf's tests, the Rust core (tests/poprf_vectors.rs, over the voprf crate) and the Node addon with an @noble/curves server " +
			"(tests/specs/intro-token.test.ts). Bytes are lowercase hex; scalars little-endian (RFC 9496); infos ASCII. key_id = hex(SHA-256(public_key)[:8]). " +
			"The group-log families' rounds are in glog-voprf.json.",
		"suite": map[string]interface{}{"name": "ristretto255-SHA512", "mode": "POPRF", "context_string": hex.EncodeToString([]byte(poprfContext))},
		"constants": map[string]interface{}{
			"intro_root_label": IntroRootLabel, "lookup_root_label": LookupRootLabel,
			"glog_write_root_label": GlogWriteRootLabel, "glog_read_root_label": GlogReadRootLabel,
			"intro_info_prefix": IntroInfoPrefix, "lookup_info_prefix": LookupInfoPrefix,
			"glog_write_info_prefix": GlogWriteInfoPrefix, "glog_read_info_prefix": GlogReadInfoPrefix,
			"key_id_bytes": KeyIDBytes, "max_batch": MaxBatch, "token_label": TokenLabel, "lookup_token_label": LookupTokenLabel,
			"token_input_bytes": TokenInputBytes, "lookup_token_input_bytes": LookupTokenInputBytes,
		},
		"rfc9497":  rfcA13,
		"roots":    roots,
		"infos":    infos,
		"tokens":   tokens,
		"batch":    batches,
		"refusals": refusals,
	}
}

// rfcA13 is RFC 9497 Appendix A.1.3 (ristretto255-SHA512, POPRF) verbatim,
// split into fields: https://www.rfc-editor.org/rfc/rfc9497.txt.
var rfcA13 = map[string]interface{}{
	"source":   "RFC 9497 Appendix A.1.3 (ristretto255-SHA512, POPRF mode), verbatim",
	"seed":     "a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3a3",
	"key_info": "74657374206b6579",
	"sk":       "145c79c108538421ac164ecbe131942136d5570b16d8bf41a24d4337da981e07",
	"pk":       "c647bef38497bc6ec077c22af65b696efa43bff3b4a1975a3e8e0a1c5a79d631",
	"vectors": []map[string]interface{}{
		{
			"name": "A.1.3.1 Test Vector 1, Batch Size 1", "inputs": []string{"00"}, "info": "7465737420696e666f",
			"blinds":              []string{"64d37aed22a27f5191de1c1d69fadb899d8862b58eb4220029e036ec4c1f6706"},
			"blinded":             []string{"c8713aa89241d6989ac142f22dba30596db635c772cbf25021fdd8f3d461f715"},
			"evaluated":           []string{"1a4b860d808ff19624731e67b5eff20ceb2df3c3c03b906f5693e2078450d874"},
			"proof":               "41ad1a291aa02c80b0915fbfbb0c0afa15a57e2970067a602ddb9e8fd6b7100de32e1ecff943a36f0b10e3dae6bd266cdeb8adf825d86ef27dbc6c0e30c52206",
			"proof_random_scalar": "222a5e897cf59db8145db8d16e597e8facb80ae7d4e26d9881aa6f61d645fc0e",
			"outputs":             []string{"ca688351e88afb1d841fde4401c79efebb2eb75e7998fa9737bd5a82a152406d38bd29f680504e54fd4587eddcf2f37a2617ac2fbd2993f7bdf45442ace7d221"},
		},
		{
			"name": "A.1.3.2 Test Vector 2, Batch Size 1", "inputs": []string{"5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a"}, "info": "7465737420696e666f",
			"blinds":              []string{"64d37aed22a27f5191de1c1d69fadb899d8862b58eb4220029e036ec4c1f6706"},
			"blinded":             []string{"f0f0b209dd4d5f1844dac679acc7761b91a2e704879656cb7c201e82a99ab07d"},
			"evaluated":           []string{"8c3c9d064c334c6991e99f286ea2301d1bde170b54003fb9c44c6d7bd6fc1540"},
			"proof":               "4c39992d55ffba38232cdac88fe583af8a85441fefd7d1d4a8d0394cd1de77018bf135c174f20281b3341ab1f453fe72b0293a7398703384bed822bfdeec8908",
			"proof_random_scalar": "222a5e897cf59db8145db8d16e597e8facb80ae7d4e26d9881aa6f61d645fc0e",
			"outputs":             []string{"7c6557b276a137922a0bcfc2aa2b35dd78322bd500235eb6d6b6f91bc5b56a52de2d65612d503236b321f5d0bebcbc52b64b92e426f29c9b8b69f52de98ae507"},
		},
		{
			"name": "A.1.3.3 Test Vector 3, Batch Size 2", "inputs": []string{"00", "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a"}, "info": "7465737420696e666f",
			"blinds":              []string{"64d37aed22a27f5191de1c1d69fadb899d8862b58eb4220029e036ec4c1f6706", "222a5e897cf59db8145db8d16e597e8facb80ae7d4e26d9881aa6f61d645fc0e"},
			"blinded":             []string{"c8713aa89241d6989ac142f22dba30596db635c772cbf25021fdd8f3d461f715", "423a01c072e06eb1cce96d23acce06e1ea64a609d7ec9e9023f3049f2d64e50c"},
			"evaluated":           []string{"1a4b860d808ff19624731e67b5eff20ceb2df3c3c03b906f5693e2078450d874", "aa1f16e903841036e38075da8a46655c94fc92341887eb5819f46312adfc0504"},
			"proof":               "43fdb53be399cbd3561186ae480320caa2b9f36cca0e5b160c4a677b8bbf4301b28f12c36aa8e11e5a7ef551da0781e863a6dc8c0b2bf5a149c9e00621f02006",
			"proof_random_scalar": "419c4f4f5052c53c45f3da494d2b67b220d02118e0857cdbcf037f9ea84bbe0c",
			"outputs": []string{
				"ca688351e88afb1d841fde4401c79efebb2eb75e7998fa9737bd5a82a152406d38bd29f680504e54fd4587eddcf2f37a2617ac2fbd2993f7bdf45442ace7d221",
				"7c6557b276a137922a0bcfc2aa2b35dd78322bd500235eb6d6b6f91bc5b56a52de2d65612d503236b321f5d0bebcbc52b64b92e426f29c9b8b69f52de98ae507",
			},
		},
	},
}

// writeGlogTokens rewrites glog-voprf.json's roots and tokens, keeping its
// set_keys (the Ed25519 checks, untouched by the POPRF).
func writeGlogTokens(t *testing.T, path string) {
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var file map[string]interface{}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	fams := families(t)
	roots := []interface{}{}
	for _, l := range []GlogLabel{GlogWrite, GlogRead} {
		f := fams["glog-"+l.Name()]
		roots = append(roots, map[string]interface{}{
			"label": l.Name(), "root_label": f.prefix, "sk": hex.EncodeToString(f.root.sk.Bytes()),
			"public_key": hex.EncodeToString(f.root.PublicKey[:]), "key_id": f.root.KeyID,
		})
	}
	tokens := []interface{}{}
	for _, c := range []struct {
		l   GlogLabel
		day int64
	}{{GlogWrite, 20772}, {GlogWrite, 20773}, {GlogRead, 20772}, {GlogRead, 20773}, {GlogWrite, 20772}, {GlogRead, 20772}, {GlogWrite, 19723}, {GlogRead, 2932896}} {
		f := fams["glog-"+c.l.Name()]
		v := tokenVector(t, f, "glog "+c.l.Name()+" day "+strconv.FormatInt(c.day, 10)+" #"+strconv.Itoa(len(tokens)), c.day)
		delete(v, "family")
		delete(v, "seed")
		v["label"] = c.l.Name()
		v["key_day"] = v["epoch"]
		delete(v, "epoch")
		nonce, _ := hex.DecodeString(v["nonce"].(string))
		v["token"] = map[string]interface{}{"d": c.day, "t": base64.StdEncoding.EncodeToString(nonce),
			"y": base64.StdEncoding.EncodeToString(mustHex(v["y"].(string)))}
		tokens = append(tokens, v)
	}
	file["roots"] = roots
	file["tokens"] = tokens
	delete(file, "keys")
	file["_note"] = "Group-log POPRF vectors (POPRF since 15/11). The seed is a TEST seed (ASCII \"TEST-ONLY glog seed, not secret!\"), never a namespace's. " +
		"roots: DeriveKeyPair(seed, root_label) in POPRF mode, key_id = hex(SHA-256(public_key)[:8]); tokens: a whole round under the label's root and the day's info " +
		"(\"anchat-glog-write-v1:\" / \"anchat-glog-read-v1:\" ‖ decimal(day)). Written by serverless/introvoprf vectors_gen_test.go (INTROVOPRF_WRITE_VECTORS=1, set_keys kept); " +
		"held by introvoprf/glog_test.go, the Rust core (tests/poprf_vectors.rs) and tests/specs/glog-token.test.ts."
	file["seed"] = hex.EncodeToString(glogTestSeed)
	writeJSON(t, path, file)
}

func mustHex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

func writeJSON(t *testing.T, path string, v interface{}) {
	t.Helper()
	out, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}
