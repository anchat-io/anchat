package introvoprf

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"filippo.io/edwards25519"
	"github.com/gtank/ristretto255"
)

// The group-log token family. tests/vectors/glog-voprf.json
// is held here and by tests/specs/glog-token.test.ts (the pin script's
// @noble/curves derivation and the Rust core's finalize over an independent
// evaluator), so the server, the pins and the device agree byte for byte.

type glogVectors struct {
	Seed  string `json:"seed"`
	Roots []struct {
		Label     string `json:"label"`
		RootLabel string `json:"root_label"`
		SK        string `json:"sk"`
		PK        string `json:"public_key"`
		KeyID     string `json:"key_id"`
	} `json:"roots"`
	Tokens []struct {
		Label             string `json:"label"`
		KeyDay            int64  `json:"key_day"`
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
		TokenHash         string `json:"token_hash"`
		Y                 string `json:"y"`
		Token             struct {
			D int64  `json:"d"`
			T string `json:"t"`
			Y string `json:"y"`
		} `json:"token"`
	} `json:"tokens"`
	SetKeys []struct {
		Name string `json:"name"`
		Key  string `json:"key"`
		OK   bool   `json:"ok"`
	} `json:"set_keys"`
}

func loadGlog(t *testing.T) glogVectors {
	t.Helper()
	raw, err := os.ReadFile("../../tests/vectors/glog-voprf.json")
	if err != nil {
		t.Fatal(err)
	}
	var v glogVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Roots) != 2 || len(v.Tokens) < 8 || len(v.SetKeys) < 15 {
		t.Fatal("the glog vectors lost their cases")
	}
	return v
}

func label(t *testing.T, s string) GlogLabel {
	t.Helper()
	l, ok := ParseGlogLabel(s)
	if !ok {
		t.Fatalf("label %q", s)
	}
	return l
}

// The TEST seed of the vectors: never a namespace's.
var glogTestSeed = []byte("TEST-ONLY glog seed, not secret!")

// 2026-11-15 is UTC day 20772.
var (
	day20772Start = time.Date(2026, 11, 15, 0, 0, 0, 0, time.UTC).UnixMilli()
	day20772Last  = time.Date(2026, 11, 15, 23, 59, 59, 999_000_000, time.UTC).UnixMilli()
	day20773Start = time.Date(2026, 11, 16, 0, 0, 0, 0, time.UTC).UnixMilli()
)

func TestGlogVectors(t *testing.T) {
	v := loadGlog(t)
	if hex.EncodeToString(glogTestSeed) != v.Seed {
		t.Fatal("the vectors' seed is not the TEST seed")
	}
	for _, r := range v.Roots {
		l := label(t, r.Label)
		if r.RootLabel != l.rootLabel() {
			t.Fatalf("%s: root label %q", r.Label, r.RootLabel)
		}
		key, err := DeriveGlogRoot(glogTestSeed, l)
		if err != nil {
			t.Fatal(err)
		}
		eqHex(t, r.Label+" sk", key.sk.Bytes(), r.SK)
		eqHex(t, r.Label+" pk", key.PublicKey[:], r.PK)
		if key.KeyID != r.KeyID {
			t.Fatalf("%s: key id %s, want %s", r.Label, key.KeyID, r.KeyID)
		}
	}
	for _, tk := range v.Tokens {
		l := label(t, tk.Label)
		info := GlogInfo(l, tk.KeyDay)
		if string(info) != tk.Info {
			t.Fatalf("%s %d: info %q", tk.Label, tk.KeyDay, info)
		}
		x := GlogTokenInput(l, h(t, tk.Nonce))
		eqHex(t, "input", x, tk.Input)
		if got := GlogSpentHash(tk.KeyDay, x); got != tk.TokenHash {
			t.Fatalf("spent hash %s, want %s", got, tk.TokenHash)
		}
		root, _ := DeriveGlogRoot(glogTestSeed, l)
		eqHex(t, "root", root.PublicKey[:], tk.PublicKey)
		tw, err := TweakedKey(root.PublicKey[:], info)
		if err != nil {
			t.Fatal(err)
		}
		eqHex(t, "tweaked key", tw[:], tk.TweakedKey)
		eqHex(t, "blinded", blindRef(t, poprfContext, x, h(t, tk.Blind)), tk.Blinded)
		ev, proof, err := root.BlindEvaluateBatchDerand([][]byte{h(t, tk.Blinded)}, info, h(t, tk.ProofRandomScalar))
		if err != nil {
			t.Fatal(err)
		}
		eqHex(t, "evaluated", ev[0], tk.Evaluated)
		eqHex(t, "proof", proof, tk.Proof)
		y, err := root.Evaluate(x, info)
		if err != nil {
			t.Fatal(err)
		}
		eqHex(t, "y", y, tk.Y)
		// The wire form redeems through the parser on its key day.
		parsed, ok := ParseGlogToken(GlogTokenWire{D: tk.Token.D, T: tk.Token.T, Y: tk.Token.Y})
		if !ok || parsed.KeyDay != tk.KeyDay {
			t.Fatalf("%s %d: the wire token does not parse", tk.Label, tk.KeyDay)
		}
		if _, err := VerifyGlogTokens(glogTestSeed, l, []GlogToken{parsed}, tk.KeyDay*glogDayMs+1); err != nil {
			t.Fatalf("%s %d: the token does not redeem on its day: %v", tk.Label, tk.KeyDay, err)
		}
	}
}

func TestGlogSetKeyVectors(t *testing.T) {
	for _, c := range loadGlog(t).SetKeys {
		if (CheckGlogSetKey(h(t, c.Key)) == nil) != c.OK {
			t.Fatalf("%s: accepted is %v", c.Name, !c.OK)
		}
	}
}

// MUTATION: write "anchat-glog-write-v1:" for both labels, or put the day in
// the input, and a value here moves.
func TestGlogLabelsInfosAndInput(t *testing.T) {
	if string(GlogInfo(GlogWrite, 20772)) != "anchat-glog-write-v1:20772" ||
		string(GlogInfo(GlogRead, 20772)) != "anchat-glog-read-v1:20772" {
		t.Fatal("info")
	}
	nonce := bytes.Repeat([]byte{9}, 32)
	w, r := GlogTokenInput(GlogWrite, nonce), GlogTokenInput(GlogRead, nonce)
	if string(w) != "anchat-glog-write-v1"+string(nonce) || string(r) != "anchat-glog-read-v1"+string(nonce) {
		t.Fatal("the input is label ‖ nonce, no day")
	}
	wk, _ := DeriveGlogRoot(glogTestSeed, GlogWrite)
	rk, _ := DeriveGlogRoot(glogTestSeed, GlogRead)
	ik, _ := DeriveIntroRoot(glogTestSeed)
	if wk.PublicKey == rk.PublicKey || wk.PublicKey == ik.PublicKey {
		t.Fatal("the labels share a root, or a glog root is an intro root")
	}
	if GlogSpentHash(20772, w) == GlogSpentHash(20773, w) {
		t.Fatal("the spent hash does not hold the key day")
	}
	if _, err := DeriveGlogRoot(glogTestSeed[:31], GlogWrite); !errors.Is(err, ErrInvalidSeed) {
		t.Fatalf("short seed: %v", err)
	}
	if _, err := DeriveGlogRoot(glogTestSeed, GlogLabel(3)); !errors.Is(err, ErrInvalidGlogLabel) {
		t.Fatalf("label 3: %v", err)
	}
	for _, d := range []int64{0, GlogMinDay - 1, GlogMaxDay + 1, day20772Start / 1000, day20772Start} {
		if err := JudgeGlogIssueDay(d, day20772Start); !errors.Is(err, ErrInvalidGlogDay) {
			t.Fatalf("day %d: %v", d, err)
		}
	}
	for _, s := range []string{"write", "read"} {
		if l, ok := ParseGlogLabel(s); !ok || l.Name() != s {
			t.Fatalf("label %s", s)
		}
	}
	if _, ok := ParseGlogLabel("Write"); ok {
		t.Fatal("a label of another spelling")
	}
	defer func() {
		if recover() == nil {
			t.Fatal("GlogTokenInput took a 31-byte nonce")
		}
	}()
	GlogTokenInput(GlogWrite, make([]byte, 31))
}

func TestGlogDayTurn(t *testing.T) {
	if GlogDay(day20772Last) != 20772 || GlogDay(day20773Start) != 20773 || GlogDay(day20772Start) != 20772 {
		t.Fatalf("days: %d %d %d", GlogDay(day20772Start), GlogDay(day20772Last), GlogDay(day20773Start))
	}
	if GlogDay(-1) != -1 || GlogDay(0) != 0 {
		t.Fatal("floor")
	}
	// Issuance at 23:59:59.999 takes 20772 and 20773; at 00:00:00 it takes 20773
	// and 20774 and refuses 20772, naming 20773.
	for _, ok := range []int64{20772, 20773} {
		if err := JudgeGlogIssueDay(ok, day20772Last); err != nil {
			t.Fatalf("issue %d at 23:59:59: %v", ok, err)
		}
	}
	assertKeyDay(t, JudgeGlogIssueDay(20774, day20772Last), 20772)
	assertKeyDay(t, JudgeGlogIssueDay(20771, day20772Last), 20772)
	for _, ok := range []int64{20773, 20774} {
		if err := JudgeGlogIssueDay(ok, day20773Start); err != nil {
			t.Fatalf("issue %d at 00:00: %v", ok, err)
		}
	}
	assertKeyDay(t, JudgeGlogIssueDay(20772, day20773Start), 20773)
	// Redemption: today alone.
	if err := JudgeGlogRedeemDay(20772, day20772Last); err != nil {
		t.Fatal(err)
	}
	assertKeyDay(t, JudgeGlogRedeemDay(20773, day20772Last), 20772)
	assertKeyDay(t, JudgeGlogRedeemDay(20772, day20773Start), 20773)
	if err := JudgeGlogRedeemDay(20773, day20773Start); err != nil {
		t.Fatal(err)
	}
	if err := JudgeGlogIssueDay(5, day20772Last); !errors.Is(err, ErrInvalidGlogDay) {
		t.Fatalf("a malformed day: %v", err)
	}
	if err := JudgeGlogRedeemDay(day20772Last, day20772Last); !errors.Is(err, ErrInvalidGlogDay) {
		t.Fatalf("a time in ms as a day: %v", err)
	}
}

func assertKeyDay(t *testing.T, err error, current int64) {
	t.Helper()
	kd, ok := err.(*GlogKeyDayError)
	if !ok {
		t.Fatalf("want GLOG_KEY_DAY, got %v", err)
	}
	if kd.Current != current {
		t.Fatalf("GLOG_KEY_DAY current %d, want %d", kd.Current, current)
	}
	if !strings.Contains(kd.Error(), GlogRefusalKeyDay) {
		t.Fatalf("message %q", kd.Error())
	}
}

// clientTokens is the device's half, over this package's primitives: blind
// each input by a fresh r, ask the server, check the proof, unblind, finalize.
func clientTokens(t *testing.T, l GlogLabel, keyDay, nowMs int64, n int, nonceByte byte) ([]GlogToken, string) {
	t.Helper()
	inputs := make([][]byte, n)
	rs := make([]*ristretto255.Scalar, n)
	blinded := make([][]byte, n)
	nonces := make([][]byte, n)
	for i := 0; i < n; i++ {
		nonces[i] = bytes.Repeat([]byte{nonceByte, byte(i), byte(i >> 8)}, 11)[:32]
		inputs[i] = GlogTokenInput(l, nonces[i])
		var wide [64]byte
		wide[0], wide[1], wide[2] = byte(i+1), nonceByte, 7
		rs[i], _ = ristretto255.NewScalar().SetUniformBytes(wide[:])
		blinded[i] = ristretto255.NewElement().ScalarMult(rs[i], hashToGroup(poprfContext, inputs[i])).Bytes()
	}
	evaluated, proof, keyID, err := IssueGlogBatch(glogTestSeed, l, keyDay, nowMs, blinded)
	if err != nil {
		t.Fatal(err)
	}
	root, _ := DeriveGlogRoot(glogTestSeed, l)
	if keyID != root.KeyID {
		t.Fatal("the answer names another root")
	}
	info := GlogInfo(l, keyDay)
	tk, _ := TweakedKey(root.PublicKey[:], info)
	tkEl, _ := decodeElement(tk[:])
	if !verifyProofForTest(t, poprfContext, tkEl, evaluated, blinded, proof) {
		t.Fatal("the issued batch's proof does not verify under the day's tweaked key")
	}
	out := make([]GlogToken, n)
	for i := range evaluated {
		e, _ := decodeElement(evaluated[i])
		inv := ristretto255.NewScalar().Invert(rs[i])
		u := ristretto255.NewElement().ScalarMult(inv, e)
		out[i] = GlogToken{KeyDay: keyDay, Nonce: nonces[i], Y: poprfFinalizeHash(inputs[i], info, u.Bytes())}
	}
	return out, keyID
}

func TestGlogIssueAndRedeem(t *testing.T) {
	toks, keyID := clientTokens(t, GlogWrite, 20772, day20772Start, GlogBatch, 1)
	want, _ := DeriveGlogRoot(glogTestSeed, GlogWrite)
	if keyID != want.KeyID {
		t.Fatal("issued under another root")
	}
	hashes, err := VerifyGlogTokens(glogTestSeed, GlogWrite, toks[:3], day20772Last)
	if err != nil {
		t.Fatal(err)
	}
	for i, hh := range hashes {
		if hh != GlogSpentHash(20772, GlogTokenInput(GlogWrite, toks[i].Nonce)) {
			t.Fatal("spent hash")
		}
	}
	// A write token never redeems as a read token.
	if _, err := VerifyGlogTokens(glogTestSeed, GlogRead, toks[:1], day20772Last); !errors.Is(err, ErrGlogTokenInvalid) {
		t.Fatalf("a write token as a read token: %v", err)
	}
	// An altered y.
	bad := toks[0]
	bad.Y = append([]byte{}, bad.Y...)
	bad.Y[5] ^= 1
	if _, err := VerifyGlogTokens(glogTestSeed, GlogWrite, []GlogToken{bad}, day20772Last); !errors.Is(err, ErrGlogTokenInvalid) {
		t.Fatalf("an altered y: %v", err)
	}
	// A token claiming another key day than the one that evaluated it: the day
	// is checked first and passes, the evaluation under that day's info fails.
	shifted := toks[0]
	shifted.KeyDay = 20773
	if _, err := VerifyGlogTokens(glogTestSeed, GlogWrite, []GlogToken{shifted}, day20773Start); !errors.Is(err, ErrGlogTokenInvalid) {
		t.Fatalf("a token relabelled to the next day: %v", err)
	}
}

func TestGlogTomorrowAndYesterday(t *testing.T) {
	// Issued on 20772 under tomorrow's key: refused on 20772 (GLOG_KEY_DAY,
	// current 20772), redeemed on 20773.
	tomorrow, _ := clientTokens(t, GlogRead, 20773, day20772Last, 2, 2)
	_, err := VerifyGlogTokens(glogTestSeed, GlogRead, tomorrow, day20772Last)
	assertKeyDay(t, err, 20772)
	if _, err := VerifyGlogTokens(glogTestSeed, GlogRead, tomorrow, day20773Start); err != nil {
		t.Fatalf("tomorrow's token on its day: %v", err)
	}
	// Today's on 20772, then on 20773: yesterday's, GLOG_KEY_DAY current 20773.
	today, _ := clientTokens(t, GlogRead, 20772, day20772Start, 1, 3)
	if _, err := VerifyGlogTokens(glogTestSeed, GlogRead, today, day20772Last); err != nil {
		t.Fatal(err)
	}
	_, err = VerifyGlogTokens(glogTestSeed, GlogRead, today, day20773Start)
	assertKeyDay(t, err, 20773)
	// The key day is judged before the token: a yesterday token with junk y is
	// still GLOG_KEY_DAY, never ErrGlogTokenInvalid.
	junk := GlogToken{KeyDay: 20771, Nonce: bytes.Repeat([]byte{4}, 32), Y: make([]byte, 64)}
	_, err = VerifyGlogTokens(glogTestSeed, GlogRead, []GlogToken{today[0], junk}, day20772Start)
	assertKeyDay(t, err, 20772)
	// Issuance two days ahead, or for yesterday.
	_, _, _, err = IssueGlogBatch(glogTestSeed, GlogWrite, 20774, day20772Last, [][]byte{hashToGroup(poprfContext, []byte{1}).Bytes()})
	assertKeyDay(t, err, 20772)
	_, _, _, err = IssueGlogBatch(glogTestSeed, GlogWrite, 20771, day20772Start, [][]byte{hashToGroup(poprfContext, []byte{1}).Bytes()})
	assertKeyDay(t, err, 20772)
	// A refused day derives nothing: the seed is not even read.
	_, _, _, err = IssueGlogBatch(nil, GlogWrite, 20771, day20772Start, nil)
	assertKeyDay(t, err, 20772)
	_, err = VerifyGlogTokens(nil, GlogWrite, []GlogToken{junk}, day20772Start)
	assertKeyDay(t, err, 20772)
}

// The spend as a redeeming function runs it, over an in-memory stand-in for
// group_log_spent: the hashes are stable, so the second redemption of a token
// finds its row; one request carrying a token twice is refused before any row.
func TestGlogDoubleSpend(t *testing.T) {
	toks, _ := clientTokens(t, GlogWrite, 20772, day20772Start, 4, 5)
	spent := map[string]int64{}
	redeem := func(ts []GlogToken) error {
		hashes, err := VerifyGlogTokens(glogTestSeed, GlogWrite, ts, day20772Last)
		if err != nil {
			return err
		}
		for _, hh := range hashes {
			if _, ok := spent[hh]; ok {
				return errors.New("GLOG_BUDGET spent")
			}
		}
		for _, hh := range hashes {
			spent[hh] = 20772
		}
		return nil
	}
	if err := redeem(toks[:2]); err != nil {
		t.Fatal(err)
	}
	if err := redeem(toks[1:3]); err == nil || err.Error() != "GLOG_BUDGET spent" {
		t.Fatalf("a spent token redeemed again: %v", err)
	}
	if _, err := VerifyGlogTokens(glogTestSeed, GlogWrite, []GlogToken{toks[3], toks[3]}, day20772Last); !errors.Is(err, ErrGlogTokenRepeated) {
		t.Fatalf("one token twice in a request: %v", err)
	}
	if _, err := VerifyGlogTokens(glogTestSeed, GlogWrite, nil, day20772Last); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("no token: %v", err)
	}
	if len(spent) != 2 {
		t.Fatalf("%d rows", len(spent))
	}
}

func TestGlogIssuedBatches(t *testing.T) {
	// Counted per (account, device, key day): 8 full batches of write, 32 of
	// read, then nothing.
	for _, c := range []struct {
		l       GlogLabel
		batches int
	}{{GlogWrite, 8}, {GlogRead, 32}} {
		issued := 0
		for i := 0; i < c.batches; i++ {
			n := GlogBatchExpected(c.l, issued)
			if n != GlogBatch {
				t.Fatalf("%s batch %d: %d", c.l.Name(), i, n)
			}
			issued += n
		}
		if issued != c.l.TokensPerDay() || GlogBatchExpected(c.l, issued) != 0 || GlogBatchExpected(c.l, issued+64) != 0 {
			t.Fatalf("%s: %d issued", c.l.Name(), issued)
		}
		if GlogBatchExpected(c.l, c.l.TokensPerDay()-10) != 10 {
			t.Fatal("a short last batch")
		}
	}
	if GlogWriteTokensPerDay != 512 || GlogReadTokensPerDay != 2048 || GlogBatch != 64 {
		t.Fatal("the fixed amounts moved")
	}
	// The add carries the write's guard between its two halves.
	if !strings.HasSuffix(GlogIssuedAddHead, "WHERE ") || !strings.Contains(GlogIssuedAddTail, "ON CONFLICT(user_id, device_id, key_day, label)") {
		t.Fatal("the issued add's halves")
	}
}

// GlogFamily is what the redeeming functions name (oramahost.GlogPrimitives):
// the wire's tokens judged as VerifyGlogTokens judges them, each refusal by the
// name the functions answer.
func TestGlogFamily_redeemsTheWireTokens(t *testing.T) {
	toks, _ := clientTokens(t, GlogWrite, 20772, day20772Start, 2, 9)
	wire := func(tk GlogToken) json.RawMessage {
		b, _ := json.Marshal(GlogTokenWire{D: tk.KeyDay, T: base64.StdEncoding.EncodeToString(tk.Nonce), Y: base64.StdEncoding.EncodeToString(tk.Y)})
		return b
	}
	f := GlogFamily{}
	hashes, refusal, _ := f.RedeemGlogTokens(glogTestSeed, "write", [][]byte{wire(toks[0]), wire(toks[1])}, day20772Last)
	if refusal != "" || len(hashes) != 2 || hashes[0] != GlogSpentHash(20772, GlogTokenInput(GlogWrite, toks[0].Nonce)) {
		t.Fatalf("two genuine write tokens: %v %q", hashes, refusal)
	}
	forged := toks[1]
	forged.Y = append([]byte{}, forged.Y...)
	forged.Y[0] ^= 1
	for name, c := range map[string]struct {
		label  string
		raw    [][]byte
		now    int64
		refuse string
	}{
		"the next day":         {"write", [][]byte{wire(toks[0])}, day20773Start, GlogRefusalKeyDay},
		"read for write":       {"read", [][]byte{wire(toks[0])}, day20772Last, GlogRefusalBudget},
		"an altered output":    {"write", [][]byte{wire(forged)}, day20772Last, GlogRefusalBudget},
		"the same token twice": {"write", [][]byte{wire(toks[0]), wire(toks[0])}, day20772Last, GlogRefusalBudget},
		"not a token":          {"write", [][]byte{json.RawMessage(`"x"`)}, day20772Last, GlogRefusalValidation},
		"a short nonce":        {"write", [][]byte{json.RawMessage(`{"d":20772,"t":"AA==","y":"AA=="}`)}, day20772Last, GlogRefusalValidation},
		"no token":             {"write", nil, day20772Last, GlogRefusalInternal},
		"an unknown label":     {"admin", [][]byte{wire(toks[0])}, day20772Last, GlogRefusalInternal},
	} {
		// MUTATION: a forged or repeated token answered as anything but
		// GLOG_BUDGET — the function charges or refuses it by another name.
		if _, got, _ := f.RedeemGlogTokens(glogTestSeed, c.label, c.raw, c.now); got != c.refuse {
			t.Errorf("%s: %q, want %q", name, got, c.refuse)
		}
	}
	if _, _, current := f.RedeemGlogTokens(glogTestSeed, "write", [][]byte{wire(toks[0])}, day20773Start); current != 20773 {
		t.Fatalf("GLOG_KEY_DAY names the server's day: %d", current)
	}
	if _, got, _ := f.RedeemGlogTokens(nil, "write", [][]byte{wire(toks[0])}, day20772Last); got != GlogRefusalInternal {
		t.Fatalf("no seed: %q", got)
	}
	if !f.CheckGlogSetKey(edwards25519.NewGeneratorPoint().Bytes()) || f.CheckGlogSetKey(make([]byte, 32)) {
		t.Fatal("the set check")
	}
}

func TestGlogTokenWire(t *testing.T) {
	b64 := base64.StdEncoding.EncodeToString
	ok := GlogTokenWire{D: 20772, T: b64(make([]byte, 32)), Y: b64(make([]byte, 64))}
	if tk, good := ParseGlogToken(ok); !good || tk.KeyDay != 20772 || len(tk.Nonce) != 32 || len(tk.Y) != 64 {
		t.Fatal("a good token")
	}
	for _, w := range []GlogTokenWire{
		{D: GlogMinDay - 1, T: ok.T, Y: ok.Y},
		{D: day20772Start, T: ok.T, Y: ok.Y},
		{D: 20772, T: b64(make([]byte, 31)), Y: ok.Y},
		{D: 20772, T: ok.T, Y: b64(make([]byte, 63))},
		{D: 20772, T: ok.T + "\n", Y: ok.Y},
		{D: 20772, T: strings.TrimRight(ok.T, "="), Y: ok.Y},
	} {
		if _, good := ParseGlogToken(w); good {
			t.Fatalf("parsed %+v", w)
		}
	}
}

// Small-order points of Ed25519, as encoded (the libsodium blocklist plus their
// sign-flipped forms): the identity, the point of order 2, two of order 4 and
// four of order 8, then non-canonical spellings of some of them.
var smallOrderEncodings = []string{
	"0100000000000000000000000000000000000000000000000000000000000000", // identity (order 1)
	"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // (0, -1), order 2
	"0000000000000000000000000000000000000000000000000000000000000000", // order 4
	"0000000000000000000000000000000000000000000000000000000000000080", // order 4
	"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05", // order 8
	"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85", // order 8
	"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a", // order 8
	"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa", // order 8
	// non-canonical
	"0100000000000000000000000000000000000000000000000000000000000080", // identity, x "negative zero"
	"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", // order 2, x "negative zero"
	"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // y = p, i.e. 0: order 4
	"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f", // y = p + 1, i.e. 1: identity
}

// primeOrderForTest decides "order exactly ℓ" another way than the code does:
// P ≠ O and [8]([8⁻¹ mod ℓ]P) = P, which fails for any torsion component (the
// integer 8·(8⁻¹ mod ℓ) is 1 + kℓ with k odd).
func primeOrderForTest(p *edwards25519.Point) bool {
	eight := make([]byte, 32)
	eight[0] = 8
	s, _ := edwards25519.NewScalar().SetCanonicalBytes(eight)
	inv := edwards25519.NewScalar().Invert(s)
	q := edwards25519.NewIdentityPoint().ScalarMult(inv, p)
	back := edwards25519.NewIdentityPoint().MultByCofactor(q)
	return p.Equal(edwards25519.NewIdentityPoint()) != 1 && back.Equal(p) == 1
}

// MUTATION: drop any one of the three checks in CheckGlogSetKey and a case
// below is accepted.
func TestGlogSetKeyCheck(t *testing.T) {
	for _, s := range smallOrderEncodings {
		b := h(t, s)
		if err := CheckGlogSetKey(b); !errors.Is(err, ErrGlogBadSetKey) {
			t.Fatalf("%s accepted", s)
		}
		// The list is what it says: each decodes to a point of small order.
		if p, err := edwards25519.NewIdentityPoint().SetBytes(b); err == nil {
			if edwards25519.NewIdentityPoint().MultByCofactor(p).Equal(edwards25519.NewIdentityPoint()) != 1 {
				t.Fatalf("%s is not of small order", s)
			}
		}
	}
	// Prime-order points are accepted: the base point and a multiple of it.
	base := edwards25519.NewGeneratorPoint()
	if err := CheckGlogSetKey(base.Bytes()); err != nil {
		t.Fatalf("the base point: %v", err)
	}
	var wide [64]byte
	wide[0], wide[9] = 42, 7
	s, _ := edwards25519.NewScalar().SetUniformBytes(wide[:])
	pt := edwards25519.NewIdentityPoint().ScalarBaseMult(s)
	if err := CheckGlogSetKey(pt.Bytes()); err != nil {
		t.Fatalf("a multiple of the base point: %v", err)
	}
	// A mixed point (prime-order part plus a torsion part): canonical, not of
	// small order, and refused.
	t8, err := edwards25519.NewIdentityPoint().SetBytes(h(t, smallOrderEncodings[4]))
	if err != nil {
		t.Fatal(err)
	}
	mixed := edwards25519.NewIdentityPoint().Add(pt, t8)
	if err := CheckGlogSetKey(mixed.Bytes()); !errors.Is(err, ErrGlogBadSetKey) {
		t.Fatal("a point with a torsion component accepted")
	}
	if primeOrderForTest(mixed) || !primeOrderForTest(pt) || primeOrderForTest(t8) {
		t.Fatal("the test's own order check is wrong")
	}
	// Every non-canonical spelling y + p (y = 0..18) that decodes is refused,
	// and its canonical spelling is judged on its order alone.
	nonCanonical := 0
	for y := 0; y <= 18; y++ {
		for _, sign := range []byte{0, 0x80} {
			enc := h(t, "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f")
			enc[0] += byte(y)
			enc[31] |= sign
			p, err := edwards25519.NewIdentityPoint().SetBytes(enc)
			if err != nil {
				continue
			}
			nonCanonical++
			if CheckGlogSetKey(enc) == nil {
				t.Fatalf("non-canonical y+p (y=%d, sign %x) accepted", y, sign)
			}
			if (CheckGlogSetKey(p.Bytes()) == nil) != primeOrderForTest(p) {
				t.Fatalf("y=%d: the canonical spelling was judged wrong", y)
			}
		}
	}
	if nonCanonical == 0 {
		t.Fatal("no non-canonical spelling decoded: the loop tests nothing")
	}
	for _, b := range [][]byte{nil, make([]byte, 31), make([]byte, 33)} {
		if CheckGlogSetKey(b) == nil {
			t.Fatalf("%d bytes accepted", len(b))
		}
	}
	// Not on the curve: y = 2 has no x.
	notOnCurve := make([]byte, 32)
	notOnCurve[0] = 2
	if _, err := edwards25519.NewIdentityPoint().SetBytes(notOnCurve); err == nil {
		t.Skip("y = 2 decodes; pick another off-curve y")
	}
	if CheckGlogSetKey(notOnCurve) == nil {
		t.Fatal("an off-curve encoding accepted")
	}
}
