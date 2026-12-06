// Command introvoprf-guest is the introvoprf package built as the functions build it (TinyGo,
// wasip1, command mode) and run on tests/vectors/voprf.json (VOPRF, the directory's
// mode), tests/vectors/poprf.json (POPRF, the token families' mode),
// tests/vectors/directory.json and tests/vectors/glog-voprf.json, which arrive on
// stdin as one object ({"voprf": …, "poprf": …, "directory": …, "glog": …}). The Go
// tests compile with the standard toolchain; this is the build that runs on the
// namespace (TinyGo is a subset, and only the built wasm shows what it
// lacks). scripts/introvoprf-wasm-smoke.mjs builds it and runs it under wazero, as
// the Orama engine does.
//
// It answers one JSON line: {"ok":true,"checks":N,"timings_us":{...}} or
// {"ok":false,"failure":"..."}. The timings are the server's own costs under
// the engine: one redemption's POPRF Evaluate, one root derivation, a day's
// issuance of 20 and of 60, one directory tag (the pepper's HKDF, the key, the
// evaluation: what every name writer pays), one group-log redemption of 8.
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"strconv"
	"time"

	"anchat/serverless/introvoprf"
)

type input struct {
	Voprf     voprfFile     `json:"voprf"`
	Poprf     poprfFile     `json:"poprf"`
	Directory directoryFile `json:"directory"`
	Glog      glogFile      `json:"glog"`
}

type rfcBlock struct {
	Seed    string `json:"seed"`
	KeyInfo string `json:"key_info"`
	PK      string `json:"pk"`
	Vectors []struct {
		Name              string   `json:"name"`
		Inputs            []string `json:"inputs"`
		Info              string   `json:"info"`
		Blinded           []string `json:"blinded"`
		Evaluated         []string `json:"evaluated"`
		ProofRandomScalar string   `json:"proof_random_scalar"`
		Proof             string   `json:"proof"`
		Outputs           []string `json:"outputs"`
	} `json:"vectors"`
}

// voprfFile is tests/vectors/voprf.json: RFC 9497 A.1.2 (the directory's mode).
type voprfFile struct {
	RFC rfcBlock `json:"rfc9497"`
}

// poprfFile is tests/vectors/poprf.json: RFC 9497 A.1.3 and the intro and
// lookup roots, infos, tokens and batches.
type poprfFile struct {
	RFC   rfcBlock `json:"rfc9497"`
	Roots []struct {
		Name      string `json:"name"`
		Seed      string `json:"seed"`
		Label     string `json:"label"`
		PublicKey string `json:"public_key"`
		KeyID     string `json:"key_id"`
	} `json:"roots"`
	Infos []struct {
		Family     string `json:"family"`
		Epoch      uint32 `json:"epoch"`
		Info       string `json:"info"`
		TweakedKey string `json:"tweaked_key"`
	} `json:"infos"`
	Batch []struct {
		Name              string   `json:"name"`
		Family            string   `json:"family"`
		Seed              string   `json:"seed"`
		Epoch             uint32   `json:"epoch"`
		Nonces            []string `json:"nonces"`
		Blinded           []string `json:"blinded"`
		Evaluated         []string `json:"evaluated"`
		ProofRandomScalar string   `json:"proof_random_scalar"`
		Proof             string   `json:"proof"`
		Ys                []string `json:"ys"`
		TokenHashes       []string `json:"token_hashes"`
	} `json:"batch"`
}

// glogFile is tests/vectors/glog-voprf.json (the group-log tokens).
type glogFile struct {
	Seed  string `json:"seed"`
	Roots []struct {
		Label     string `json:"label"`
		PublicKey string `json:"public_key"`
		KeyID     string `json:"key_id"`
	} `json:"roots"`
	Tokens []struct {
		Label             string `json:"label"`
		KeyDay            int64  `json:"key_day"`
		Nonce             string `json:"nonce"`
		Input             string `json:"input"`
		Blinded           string `json:"blinded"`
		ProofRandomScalar string `json:"proof_random_scalar"`
		Evaluated         string `json:"evaluated"`
		Proof             string `json:"proof"`
		TokenHash         string `json:"token_hash"`
		Y                 string `json:"y"`
	} `json:"tokens"`
	SetKeys []struct {
		Name string `json:"name"`
		Key  string `json:"key"`
		OK   bool   `json:"ok"`
	} `json:"set_keys"`
}

type directoryFile struct {
	Key struct {
		Pepper string `json:"pepper"`
		Seed   string `json:"seed"`
		PK     string `json:"pk"`
	} `json:"key"`
	Names []struct {
		Form              string `json:"form"`
		Normalized        string `json:"normalized"`
		Tag               string `json:"tag"`
		Blinded           string `json:"blinded"`
		Evaluated         string `json:"evaluated"`
		ProofRandomScalar string `json:"proof_random_scalar"`
		Proof             string `json:"proof"`
	} `json:"names"`
}

var checks int

func fail(msg string) {
	out, _ := json.Marshal(map[string]interface{}{"ok": false, "failure": msg})
	os.Stdout.Write(append(out, '\n'))
	os.Exit(1)
}

func unhex(s string) []byte {
	b, err := hex.DecodeString(s)
	if err != nil {
		fail("bad hex in the vectors: " + s)
	}
	return b
}

func unhexAll(ss []string) [][]byte {
	out := make([][]byte, len(ss))
	for i, s := range ss {
		out[i] = unhex(s)
	}
	return out
}

func same(what string, got []byte, want string) {
	checks++
	if hex.EncodeToString(got) != want {
		fail(what + ": got " + hex.EncodeToString(got) + ", want " + want)
	}
}

// root derives a token family's root as the functions do.
func root(family, seed string) introvoprf.RootKey {
	var k introvoprf.RootKey
	var err error
	switch family {
	case "intro":
		k, err = introvoprf.DeriveIntroRoot(unhex(seed))
	case "lookup":
		k, err = introvoprf.DeriveLookupRoot(unhex(seed))
	default:
		fail("family " + family)
	}
	if err != nil {
		fail("derive root: " + err.Error())
	}
	return k
}

func info(family string, epoch uint32) []byte {
	if family == "lookup" {
		return introvoprf.LookupInfo(epoch)
	}
	return introvoprf.IntroInfo(epoch)
}

func tokenInput(family string, epoch uint32, nonce []byte) []byte {
	if family == "lookup" {
		return introvoprf.LookupTokenInput(epoch, nonce)
	}
	return introvoprf.TokenInput(epoch, nonce)
}

func micros(d time.Duration, n int) int64 { return d.Microseconds() / int64(n) }

func main() {
	raw, err := io.ReadAll(os.Stdin)
	if err != nil {
		fail("stdin: " + err.Error())
	}
	var in input
	if err := json.Unmarshal(raw, &in); err != nil {
		fail("the vectors do not decode under TinyGo: " + err.Error())
	}
	checkVoprf(in.Voprf)
	checkPoprf(in.Poprf)
	directoryTag := checkDirectory(in.Directory)
	glogVerify := checkGlog(in.Glog)

	// Costs under the engine: the intro family's.
	p := in.Poprf
	var b20, b50 = p.Batch[0], p.Batch[1]
	k := root(b20.Family, b20.Seed)
	inf := info(b20.Family, b20.Epoch)
	x := tokenInput(b20.Family, b20.Epoch, unhex(b20.Nonces[0]))
	const n = 40
	t0 := time.Now()
	for i := 0; i < n; i++ {
		if _, err := k.Evaluate(x, inf); err != nil {
			fail("Evaluate: " + err.Error())
		}
	}
	evaluate := micros(time.Since(t0), n)
	t0 = time.Now()
	for i := 0; i < n; i++ {
		root(b20.Family, b20.Seed)
	}
	derive := micros(time.Since(t0), n)
	t0 = time.Now()
	for i := 0; i < 4; i++ {
		if _, _, err := k.BlindEvaluateBatch(unhexAll(b20.Blinded), inf); err != nil {
			fail("batch 20: " + err.Error())
		}
	}
	batch20 := micros(time.Since(t0), 4)
	sixty := append(unhexAll(b50.Blinded), unhexAll(b20.Blinded)[:10]...)
	t0 = time.Now()
	for i := 0; i < 4; i++ {
		if _, _, err := k.BlindEvaluateBatch(sixty, inf); err != nil {
			fail("batch 60: " + err.Error())
		}
	}
	batch60 := micros(time.Since(t0), 4)

	out, _ := json.Marshal(map[string]interface{}{
		"ok":     true,
		"checks": checks,
		"timings_us": map[string]int64{
			"evaluate":      evaluate,
			"derive_key":    derive,
			"batch_of_20":   batch20,
			"batch_of_60":   batch60,
			"directory_tag": directoryTag,
			"glog_verify_8": glogVerify,
		},
	})
	os.Stdout.Write(append(out, '\n'))
}

// checkVoprf holds the VOPRF (the directory's mode) to RFC 9497 A.1.2.
func checkVoprf(f voprfFile) {
	k, err := introvoprf.DeriveKeyWithInfo(unhex(f.RFC.Seed), unhex(f.RFC.KeyInfo))
	if err != nil {
		fail("DeriveKeyWithInfo: " + err.Error())
	}
	same("RFC 9497 A.1.2 pkSm", k.PublicKey[:], f.RFC.PK)
	for _, v := range f.RFC.Vectors {
		ev, proof, err := k.BlindEvaluateBatchDerand(unhexAll(v.Blinded), unhex(v.ProofRandomScalar))
		if err != nil {
			fail(v.Name + ": " + err.Error())
		}
		for i := range ev {
			same(v.Name+" evaluated", ev[i], v.Evaluated[i])
			y, err := k.Evaluate(unhex(v.Inputs[i]))
			if err != nil {
				fail(v.Name + ": " + err.Error())
			}
			same(v.Name+" output", y, v.Outputs[i])
		}
		same(v.Name+" proof", proof, v.Proof)
	}
	if _, _, err := k.BlindEvaluateBatch([][]byte{make([]byte, 32)}); err != introvoprf.ErrInvalidElement {
		fail("the identity was evaluated")
	}
	checks++
}

// checkPoprf holds the POPRF to RFC 9497 A.1.3 (all three vectors, the batch of
// two included) and the intro and lookup families to poprf.json under TinyGo.
func checkPoprf(f poprfFile) {
	if len(f.RFC.Vectors) != 3 || len(f.Roots) < 2 || len(f.Batch) < 2 || len(f.Infos) < 4 {
		fail("poprf.json lost its cases")
	}
	rk, err := introvoprf.DeriveRootKeyWithInfo(unhex(f.RFC.Seed), unhex(f.RFC.KeyInfo))
	if err != nil {
		fail("DeriveRootKeyWithInfo: " + err.Error())
	}
	same("RFC 9497 A.1.3 pkSm", rk.PublicKey[:], f.RFC.PK)
	for _, v := range f.RFC.Vectors {
		inf := unhex(v.Info)
		ev, proof, err := rk.BlindEvaluateBatchDerand(unhexAll(v.Blinded), inf, unhex(v.ProofRandomScalar))
		if err != nil {
			fail(v.Name + ": " + err.Error())
		}
		for i := range ev {
			same(v.Name+" evaluated", ev[i], v.Evaluated[i])
			y, err := rk.Evaluate(unhex(v.Inputs[i]), inf)
			if err != nil {
				fail(v.Name + ": " + err.Error())
			}
			same(v.Name+" output", y, v.Outputs[i])
		}
		same(v.Name+" proof", proof, v.Proof)
	}
	for _, r := range f.Roots {
		k := root(r.Name, r.Seed)
		same(r.Name+" root", k.PublicKey[:], r.PublicKey)
		checks++
		if k.KeyID != r.KeyID {
			fail(r.Name + ": key id")
		}
	}
	for _, i := range f.Infos {
		k := root(i.Family, f.Roots[0].Seed)
		inf := info(i.Family, i.Epoch)
		checks++
		if string(inf) != i.Info {
			fail("info " + string(inf))
		}
		tk, err := introvoprf.TweakedKey(k.PublicKey[:], inf)
		if err != nil {
			fail("TweakedKey: " + err.Error())
		}
		same(i.Info+" tweaked key", tk[:], i.TweakedKey)
	}
	for _, b := range f.Batch {
		k := root(b.Family, b.Seed)
		inf := info(b.Family, b.Epoch)
		ev, proof, err := k.BlindEvaluateBatchDerand(unhexAll(b.Blinded), inf, unhex(b.ProofRandomScalar))
		if err != nil {
			fail(b.Name + ": " + err.Error())
		}
		for i := range ev {
			same(b.Name+" evaluated", ev[i], b.Evaluated[i])
		}
		same(b.Name+" proof", proof, b.Proof)
		for i, n := range b.Nonces {
			x := tokenInput(b.Family, b.Epoch, unhex(n))
			checks++
			if introvoprf.TokenHash(x) != b.TokenHashes[i] {
				fail(b.Name + ": token hash " + strconv.Itoa(i))
			}
			ok, err := k.VerifyToken(x, inf, unhex(b.Ys[i]))
			checks++
			if err != nil || !ok {
				fail(b.Name + ": token does not redeem " + strconv.Itoa(i))
			}
		}
		// A month's token never redeems under the next month's info.
		ok, _ := k.VerifyToken(tokenInput(b.Family, b.Epoch, unhex(b.Nonces[0])), info(b.Family, b.Epoch+1), unhex(b.Ys[0]))
		checks++
		if ok {
			fail(b.Name + ": a token redeems under another month's info")
		}
		// A live batch draws its proof randomness from the WASI source.
		liveEval, liveProof, err := k.BlindEvaluateBatch(unhexAll(b.Blinded), inf)
		checks++
		if err != nil || len(liveEval) != len(b.Blinded) || bytes.Equal(liveProof, unhex(b.Proof)) {
			fail(b.Name + ": live batch")
		}
	}
}

// checkDirectory holds the directory (crypto/hkdf, the key, the tags, the blind
// evaluations) to directory.json under TinyGo, and returns one directory tag's
// cost in µs.
func checkDirectory(d directoryFile) int64 {
	pepper := unhex(d.Key.Pepper)
	seed, err := introvoprf.DirectorySeed(pepper)
	if err != nil {
		fail("DirectorySeed: " + err.Error())
	}
	same("dir_seed", seed, d.Key.Seed)
	k, err := introvoprf.DirectoryKey(pepper)
	if err != nil {
		fail("DirectoryKey: " + err.Error())
	}
	same("pkD", k.PublicKey[:], d.Key.PK)
	for _, n := range d.Names {
		tag, err := introvoprf.DirectoryTagOf(pepper, n.Form, n.Normalized)
		checks++
		if err != nil || tag != n.Tag {
			fail("directory tag of " + n.Form + " " + n.Normalized)
		}
		ev, proof, err := k.BlindEvaluateBatchDerand([][]byte{unhex(n.Blinded)}, unhex(n.ProofRandomScalar))
		if err != nil {
			fail("directory evaluate: " + err.Error())
		}
		same("directory evaluated", ev[0], n.Evaluated)
		same("directory proof", proof, n.Proof)
	}
	const n = 20
	t0 := time.Now()
	for i := 0; i < n; i++ {
		if _, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormUsername, "alice_01"); err != nil {
			fail("DirectoryTagOf: " + err.Error())
		}
	}
	return micros(time.Since(t0), n)
}

// checkGlog holds the group-log tokens to glog-voprf.json under TinyGo:
// each label's root, each token's round under the day's info, its spent hash,
// the redemption on its day (and GLOG_KEY_DAY the day after, by a type
// assertion), a live batch for tomorrow, and the set-key check. It returns one
// redemption of 8 tokens' cost in µs.
func checkGlog(g glogFile) int64 {
	if len(g.Roots) != 2 || len(g.Tokens) < 8 || len(g.SetKeys) < 15 {
		fail("glog-voprf.json lost its cases")
	}
	seed := unhex(g.Seed)
	for _, r := range g.Roots {
		l, ok := introvoprf.ParseGlogLabel(r.Label)
		if !ok {
			fail("glog label " + r.Label)
		}
		k, err := introvoprf.DeriveGlogRoot(seed, l)
		if err != nil {
			fail("DeriveGlogRoot: " + err.Error())
		}
		same("glog "+r.Label+" root", k.PublicKey[:], r.PublicKey)
		checks++
		if k.KeyID != r.KeyID {
			fail("glog " + r.Label + " key id")
		}
	}
	var batch []introvoprf.GlogToken
	var batchLabel introvoprf.GlogLabel
	var batchDay int64
	for _, tk := range g.Tokens {
		l, _ := introvoprf.ParseGlogLabel(tk.Label)
		x := introvoprf.GlogTokenInput(l, unhex(tk.Nonce))
		same("glog input", x, tk.Input)
		checks++
		if introvoprf.GlogSpentHash(tk.KeyDay, x) != tk.TokenHash {
			fail("glog spent hash")
		}
		k, _ := introvoprf.DeriveGlogRoot(seed, l)
		ev, proof, err := k.BlindEvaluateBatchDerand([][]byte{unhex(tk.Blinded)}, introvoprf.GlogInfo(l, tk.KeyDay), unhex(tk.ProofRandomScalar))
		if err != nil {
			fail("glog evaluate: " + err.Error())
		}
		same("glog evaluated", ev[0], tk.Evaluated)
		same("glog proof", proof, tk.Proof)
		tok := introvoprf.GlogToken{KeyDay: tk.KeyDay, Nonce: unhex(tk.Nonce), Y: unhex(tk.Y)}
		nowMs := tk.KeyDay*86400000 + 43200000
		hashes, err := introvoprf.VerifyGlogTokens(seed, l, []introvoprf.GlogToken{tok}, nowMs)
		checks++
		if err != nil || len(hashes) != 1 || hashes[0] != tk.TokenHash {
			fail("a glog token does not redeem on its day")
		}
		_, err = introvoprf.VerifyGlogTokens(seed, l, []introvoprf.GlogToken{tok}, nowMs+86400000)
		kd, isKeyDay := err.(*introvoprf.GlogKeyDayError)
		checks++
		if !isKeyDay || kd.Current != tk.KeyDay+1 {
			fail("a glog token of yesterday is not GLOG_KEY_DAY")
		}
		// The same token as a request carries it, through GlogFamily (what every
		// token-paid group-log function names): its JSON decoded under TinyGo's
		// reflect, judged, and the day after GLOG_KEY_DAY with the server's day.
		wire, err := json.Marshal(introvoprf.GlogTokenWire{D: tk.KeyDay, T: base64.StdEncoding.EncodeToString(tok.Nonce),
			Y: base64.StdEncoding.EncodeToString(tok.Y)})
		if err != nil {
			fail("glog token wire: " + err.Error())
		}
		fam := introvoprf.GlogFamily{}
		got, refusal, _ := fam.RedeemGlogTokens(seed, tk.Label, [][]byte{wire}, nowMs)
		checks++
		if refusal != "" || len(got) != 1 || got[0] != tk.TokenHash {
			fail("GlogFamily does not redeem a glog token on its day: " + refusal)
		}
		_, refusal, current := fam.RedeemGlogTokens(seed, tk.Label, [][]byte{wire}, nowMs+86400000)
		checks++
		if refusal != introvoprf.GlogRefusalKeyDay || current != tk.KeyDay+1 {
			fail("GlogFamily: a glog token of yesterday is not GLOG_KEY_DAY")
		}
		if len(batch) == 0 {
			batchLabel, batchDay = l, tk.KeyDay
		}
		if l == batchLabel && tk.KeyDay == batchDay {
			batch = append(batch, tok)
		}
	}
	// A live batch for tomorrow: the WASI random source, the curve.
	first := g.Tokens[0]
	ev, proof, keyID, err := introvoprf.IssueGlogBatch(seed, introvoprf.GlogWrite, first.KeyDay+1, first.KeyDay*86400000, [][]byte{unhex(first.Blinded)})
	checks++
	if err != nil || len(ev) != 1 || len(proof) != 64 || keyID != g.Roots[0].KeyID {
		fail("a live glog batch for tomorrow")
	}
	for _, c := range g.SetKeys {
		checks++
		if (introvoprf.CheckGlogSetKey(unhex(c.Key)) == nil) != c.OK {
			fail("glog set key: " + c.Name)
		}
	}
	// One redemption's cost: the tokens of one label and day, at most 8.
	if len(batch) > 8 {
		batch = batch[:8]
	}
	nowMs := batchDay*86400000 + 43200000
	const n = 10
	t0 := time.Now()
	for i := 0; i < n; i++ {
		if _, err := introvoprf.VerifyGlogTokens(seed, batchLabel, batch, nowMs); err != nil {
			fail("VerifyGlogTokens: " + err.Error())
		}
	}
	return micros(time.Since(t0), n) * 8 / int64(len(batch))
}
