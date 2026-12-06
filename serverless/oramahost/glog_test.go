//go:build !wasip1

package oramahost

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The group log's wire and judgements (glog.go, glogappend.go, glogwrite.go):
// real Ed25519 throughout; the VOPRF family is faked (GlogFakeCrypto), its own
// tests are introvoprf's. The wire is held to tests/vectors/glog-wire.json,
// which glogWire.ts writes (tests/specs/glog-wire-vectors.test.ts).

// glogClock is 2026-11-15 12:00 UTC.
const glogClock = int64(1794744000000)

var glogDay = GlogDayOf(glogClock)

type glogFx struct {
	logID               []byte
	token, admin, owner ed25519.PrivateKey
	tailRev             int64
	tailHash            []byte
	setGen              int64
}

func newGlogFx() glogFx {
	return glogFx{logID: GlogTestLogID(7), token: GlogTestKey(1), admin: GlogTestKey(2), owner: GlogTestKey(3),
		tailRev: 4, tailHash: bytes.Repeat([]byte{0x44}, 32), setGen: 2}
}

func (f glogFx) logHex() string { return glogHex(f.logID) }

func (f glogFx) clear(mut func(*GlogClear)) GlogClear {
	c := GlogClear{V: 1, LogID: f.logID, Rev: f.tailRev + 1, PrevHash: f.tailHash, Nonce: GlogTestNonce(9)}
	if mut != nil {
		mut(&c)
	}
	return c
}

func (f glogFx) row() *glogLogRow {
	return &glogLogRow{LogID: f.logHex(), State: "live", OwnerPub: GlogPubHex(f.owner), AdminPub: GlogPubHex(f.admin),
		TailRev: f.tailRev, TailHash: glogHex(f.tailHash), SetGen: f.setGen}
}

func (f glogFx) state() glogAppendState {
	return glogAppendState{Log: f.row(), TokenInSet: true, Spent: map[string]bool{}}
}

func (f glogFx) set(gen int64, keys ...ed25519.PrivateKey) *GlogClearSet {
	s := &GlogClearSet{SetGen: gen, Wraps: [][]byte{[]byte("wrap")}, OwnerWrap: []byte("owner")}
	for _, k := range keys {
		s.Tokens = append(s.Tokens, GlogPubOf(k))
	}
	return s
}

// parsed is the entry as the handler holds it after its free checks.
func parsed(t *testing.T, e GlogTestEntry) *glogEntry {
	t.Helper()
	ResetHost()
	var pe *glogEntry
	out := RunMain(t, func() {
		var ok bool
		if pe, ok = parseGlogEntry(e.Clear, e.Sealed, e.Removal); !ok {
			pe = nil
		}
	}, "")
	if pe == nil {
		t.Fatalf("the entry does not parse: %s", out)
	}
	return pe
}

func (f glogFx) tokenCred(e GlogTestEntry) *glogCredential {
	return &glogCredential{tokenPub: GlogPubOf(f.token), tokenHex: GlogPubHex(f.token), sigToken: ed25519.Sign(f.token, e.AppendMsg)}
}

// --- the wire: the client's vectors ------------------------------------------

type glogWireVectors struct {
	Entries []struct {
		Name          string `json:"name"`
		LogID         string `json:"log_id"`
		Rev           int64  `json:"rev"`
		PrevHash      string `json:"prev_hash"`
		Clear         string `json:"clear"`
		Sealed        string `json:"sealed"`
		RemovalSealed string `json:"removal_sealed"`
		Class         int    `json:"class"`
		AppendMsg     string `json:"append_msg"`
		EntryHash     string `json:"entry_hash"`
		Receipt       string `json:"receipt"`
		OwnerCallMsg  string `json:"owner_call_msg"`
		AdminPub      string `json:"admin_pub"`
		OwnerPub      string `json:"owner_pub"`
		Want          struct {
			SealedLen    uint32   `json:"sealed_len"`
			SetGen       int64    `json:"set_gen"`
			Tokens       []string `json:"tokens"`
			Wraps        int      `json:"wraps"`
			OwnerWrap    string   `json:"owner_wrap"`
			AdminGen     int64    `json:"admin_gen"`
			AdminPubNext string   `json:"admin_pub_next"`
			OwnerGen     int64    `json:"owner_gen"`
			OwnerPubNext string   `json:"owner_pub_next"`
			RootSeq      int64    `json:"root_seq"`
			Restate      bool     `json:"restate"`
			EndsSelf     bool     `json:"ends_self"`
			Keys         bool     `json:"keys"`
			Final        string   `json:"final"`
			Full         bool     `json:"full"`
			SigAdmin     bool     `json:"sig_admin"`
			SigOwner     bool     `json:"sig_owner"`
		} `json:"want"`
	} `json:"entries"`
	Messages  map[string]string `json:"messages"`
	Malformed map[string]string `json:"malformed"`
}

func readGlogWireVectors(t *testing.T) glogWireVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "tests", "vectors", "glog-wire.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v glogWireVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	if len(v.Entries) < 7 || len(v.Malformed) < 13 {
		t.Fatalf("the vectors are not all there: %d entries, %d malformed", len(v.Entries), len(v.Malformed))
	}
	return v
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestGlog_clientWireVectors(t *testing.T) {
	v := readGlogWireVectors(t)
	receiptPub := unhex(t, v.Messages["receipt_pub"])
	for _, x := range v.Entries {
		ResetHost()
		var e *glogEntry
		out := RunMain(t, func() { e, _ = parseGlogEntry(x.Clear, x.Sealed, x.RemovalSealed) }, "")
		if e == nil {
			t.Fatalf("%s: the server refuses the client's entry: %s", x.Name, out)
		}
		c, w := e.clear, x.Want
		// MUTATION: any byte of the reading off — a field the server applies
		// differs from the one the member judged.
		if e.logID != x.LogID || c.Rev != x.Rev || e.prevHash != x.PrevHash || c.SealedLen != w.SealedLen || e.size != x.Class {
			t.Errorf("%s: the header: %+v", x.Name, c)
		}
		if got := glogHex(e.appendMsg); got != x.AppendMsg {
			t.Errorf("%s: appendMessage differs", x.Name)
		}
		if got := glogHex(e.entryHash); got != x.EntryHash {
			t.Errorf("%s: entryHash differs", x.Name)
		}
		if !ed25519.Verify(receiptPub, GlogReceiptMsg(c.LogID, c.Rev, e.entryHash), glogMustB64(t, x.Receipt)) {
			t.Errorf("%s: receiptMessage differs", x.Name)
		}
		if got := glogHex(GlogOwnerCallMsg(GlogFnAppend, c.LogID, glogH(e.appendMsg), 29912400, 3)); got != x.OwnerCallMsg {
			t.Errorf("%s: ownerCallMessage differs", x.Name)
		}
		if !bytes.Equal(EncodeGlogClearBody(c), e.body) {
			t.Errorf("%s: the body does not re-encode", x.Name)
		}
		set := c.Set
		if (set == nil) != (w.SetGen < 0) || (set != nil && (set.SetGen != w.SetGen || len(set.Tokens) != len(w.Tokens) ||
			len(set.Wraps) != w.Wraps || glogHex(set.OwnerWrap) != w.OwnerWrap)) {
			t.Errorf("%s: the set: %+v", x.Name, set)
		}
		for i := range w.Tokens {
			if set != nil && glogHex(set.Tokens[i]) != w.Tokens[i] {
				t.Errorf("%s: token %d", x.Name, i)
			}
		}
		if (c.Admin == nil) != (w.AdminGen < 0) || (c.Admin != nil && (c.Admin.AdminGen != w.AdminGen || glogHex(c.Admin.AdminPubNext) != w.AdminPubNext)) {
			t.Errorf("%s: the admin op", x.Name)
		}
		if (c.Owner == nil) != (w.OwnerGen < 0) || (c.Owner != nil && (c.Owner.OwnerGen != w.OwnerGen || glogHex(c.Owner.OwnerPubNext) != w.OwnerPubNext)) {
			t.Errorf("%s: the owner op", x.Name)
		}
		if (c.Root == nil) != (w.RootSeq < 0) || (c.Root != nil && c.Root.RootSeq != w.RootSeq) {
			t.Errorf("%s: the root", x.Name)
		}
		if c.Restate != w.Restate || c.EndsSelf != w.EndsSelf || c.Keys != w.Keys || c.Final != w.Final || c.Full != w.Full {
			t.Errorf("%s: the flags", x.Name)
		}
		if (e.sigAdmin != nil) != w.SigAdmin || (e.sigOwner != nil) != w.SigOwner {
			t.Errorf("%s: the signatures' presence", x.Name)
		}
		if w.SigAdmin && !VerifyEd25519Strict(e.sigAdmin, GlogAdminSigMsg(e.body), unhex(t, x.AdminPub)) {
			t.Errorf("%s: adminSigMessage differs", x.Name)
		}
		if w.SigOwner && !VerifyEd25519Strict(e.sigOwner, GlogOwnerSigMsg(e.body), unhex(t, x.OwnerPub)) {
			t.Errorf("%s: ownerSigMessage differs", x.Name)
		}
	}
	logID := GlogTestLogID(7)
	blob := bytes.Repeat([]byte{5}, 16384)
	box := bytes.Repeat([]byte{6}, 561)
	for name, got := range map[string][]byte{
		"admin_sig_msg":    GlogAdminSigMsg([]byte("body")),
		"owner_sig_msg":    GlogOwnerSigMsg([]byte("body")),
		"slot_msg":         GlogSlotMsg(logID, 2, 7, blob),
		"slot_receipt_msg": GlogSlotReceiptMsg(logID, GlogPubOf(GlogTestKey(1)), 2, 8, glogH(blob)),
		"box_put_msg":      GlogBoxPutMsg(logID, 2, box),
		"box_id":           GlogBoxID(box),
		"owner_call_msg":   GlogOwnerCallMsg(GlogFnRead, logID, bytes.Repeat([]byte{0xee}, 32), 29912400, 9),
	} {
		if glogHex(got) != v.Messages[name] {
			t.Errorf("%s differs from glogWire.ts", name)
		}
	}
	for name, clear := range v.Malformed {
		ResetHost()
		raw, _ := base64.StdEncoding.DecodeString(clear)
		body, _, _, ok := decodeGlogClearWire(raw)
		if ok {
			_, ok = decodeGlogClearBody(body)
		}
		// MUTATION: a lenient decoder — two spellings of one clear, or a clear
		// the client refuses that the server applies.
		if ok {
			t.Errorf("%s: the server reads a clear the client refuses", name)
		}
	}
}

func TestGlog_aSetAbove256ParsesAndIsBadSet(t *testing.T) {
	f := newGlogFx()
	keys := make([]ed25519.PrivateKey, GlogMaxSetTokens+1)
	for i := range keys {
		keys[i] = GlogTestKey(byte(i))
	}
	e := GlogBuild(f.clear(func(c *GlogClear) { c.Set = f.set(3, keys...) }), GlogClass64K, nil, f.admin, nil)
	pe := parsed(t, e)
	// MUTATION: the 256 bound dropped — a set above the private group's cap.
	if v := judgeGlogAppend(GlogFakeCrypto{}, pe, f.tokenCred(e), f.state(), nil, glogDay); v.code != GlogBadSet {
		t.Fatalf("257 tokens: %+v", v)
	}
	e = GlogBuild(f.clear(func(c *GlogClear) { c.Set = f.set(3, keys[:GlogMaxSetTokens]...) }), GlogClass64K, nil, f.admin, nil)
	if v := judgeGlogAppend(GlogFakeCrypto{}, parsed(t, e), f.tokenCred(e), f.state(), nil, glogDay); v.refused() {
		t.Fatalf("256 tokens: %+v", v)
	}
}

// `full`: a frame of its own right after `set`, and only with it
// (glogWire.ts decodeClearBody: "full without set").
func TestGlog_theFullFlagReadsOnlyBesideASet(t *testing.T) {
	f := newGlogFx()
	full := f.clear(func(c *GlogClear) {
		c.Set = f.set(3, f.token)
		c.Full = true
		c.Admin = &GlogClearAdmin{AdminGen: 1, AdminPubNext: GlogPubOf(f.admin)}
	})
	body := EncodeGlogClearBody(full)
	c, ok := decodeGlogClearBody(body)
	if !ok || !c.Full || c.Set == nil || c.Admin == nil {
		t.Fatalf("a full rekey reads back: %+v", c)
	}
	light := full
	light.Full = false
	if bytes.Equal(EncodeGlogClearBody(light), body) {
		t.Fatal("full is a frame of its own")
	}
	head := func() []interface{} {
		return []interface{}{GlogClearLabel, int64(1), f.logID, f.tailRev + 1, f.tailHash, GlogTestNonce(9), []byte{0, 0, 0, 16}}
	}
	set := []interface{}{"set", int64(3), 1, GlogPubOf(f.token), 0, []byte{}}
	// The frames below are refused for `full` alone: without it they read.
	for _, ok := range [][]interface{}{head(), append(head(), set...), append(append(head(), set...), "full")} {
		if _, read := decodeGlogClearBody(CanonicalBytes(ok...)); !read {
			t.Fatalf("a well-formed clear does not read: %v", ok)
		}
	}
	for name, frames := range map[string][]interface{}{
		// MUTATION: full read without its set — a member entry claims the 2 MiB class.
		"full without set":  append(head(), "full"),
		"full before set":   append(append(head(), "full"), set...),
		"full twice":        append(append(head(), set...), "full", "full"),
		"full after admin":  append(append(head(), set...), "admin", int64(1), GlogPubOf(f.admin), "full"),
		"full with a value": append(append(head(), set...), "full", "yes"),
	} {
		if _, ok := decodeGlogClearBody(CanonicalBytes(frames...)); ok {
			t.Errorf("%s: read", name)
		}
	}
	// What the server answers: GLOG_MALFORMED clear_body, free.
	e := GlogBuild(f.clear(nil), GlogClass4K, nil, nil, nil)
	raw := EncodeGlogClearWire(CanonicalBytes(append(head(), "full")...), nil, nil)
	ResetHost()
	if out := RunMain(t, func() { parseGlogEntry(glogB64Enc(raw), e.Sealed, "") }, ""); !bytes.Contains([]byte(out), []byte(`"reason":"clear_body"`)) {
		t.Fatalf("full without set on the wire: %s", out)
	}
}

func TestGlog_anEntryIsExactlyOneClassItsOpsAllow(t *testing.T) {
	f := newGlogFx()
	for _, c := range []struct {
		name  string
		clear GlogClear
		class int
		ok    bool
	}{
		{"a member entry, 4 KiB", f.clear(nil), GlogClass4K, true},
		{"a member entry, 256 KiB", f.clear(nil), GlogClass256K, true},
		// MUTATION: the class bound by op dropped — a member entry of 2 MiB.
		{"a member entry, 512 KiB", f.clear(nil), GlogClass512K, false},
		{"a root entry with no set, 512 KiB", f.clear(func(c *GlogClear) {
			c.Root = &GlogClearRoot{RootSeq: 1, PrevRootHash: GlogZero, AdminsCommit: GlogZero}
		}), GlogClass512K, false},
		// A light rekey stops at 512 KiB; only a full checkpoint
		// (`clear.full`) may use the 2 MiB class.
		{"a light rekey, 512 KiB", f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token) }), GlogClass512K, true},
		// MUTATION: the class by `full` dropped — every member downloads a 2 MiB
		// light rekey.
		{"a light rekey, 1 MiB", f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token) }), GlogClass1M, false},
		{"a light rekey, 2 MiB", f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token) }), GlogClass2M, false},
		{"a full checkpoint, 2 MiB", f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token); c.Full = true }), GlogClass2M, true},
		{"a full checkpoint, 64 KiB", f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token); c.Full = true }), GlogClass64K, true},
	} {
		e := GlogBuild(c.clear, c.class, nil, nil, nil)
		ResetHost()
		out := RunMain(t, func() { parseGlogEntry(e.Clear, e.Sealed, "") }, "")
		got := !bytes.Contains([]byte(out), []byte(GlogTooLarge))
		if got != c.ok {
			t.Errorf("%s: accepted=%v, want %v (%s)", c.name, got, c.ok, out)
		}
		if !c.ok && c.clear.Set != nil && !bytes.Contains([]byte(out), []byte(`"class":524288`)) {
			t.Errorf("%s: GLOG_TOO_LARGE names the light rekey's 512 KiB: %s", c.name, out)
		}
	}
	// sealed_len that is not sealed's length.
	e := GlogBuild(f.clear(nil), GlogClass4K, nil, nil, nil)
	short := base64.StdEncoding.EncodeToString(e.SealedRaw[1:])
	ResetHost()
	if out := RunMain(t, func() { parseGlogEntry(e.Clear, short, "") }, ""); !bytes.Contains([]byte(out), []byte("sealed_len")) {
		t.Fatalf("a sealed shorter than sealed_len: %s", out)
	}
	for n, want := range map[int]int{GlogClass4K: 1, GlogClass16K: 1, GlogClass64K: 4, GlogClass256K: 16, GlogClass512K: 32, GlogClass2M: 128} {
		if got := GlogWriteTokensFor(n); got != want {
			t.Errorf("tokens for %d: %d, want %d", n, got, want)
		}
	}
}

// --- the append's judgement --------------------------------------------------------

func TestGlogAppend_eachRefusalByName(t *testing.T) {
	f := newGlogFx()
	p := GlogFakeCrypto{}
	member := GlogBuild(f.clear(nil), GlogClass16K, nil, nil, nil)
	hashes := []string{"h0"}
	other := GlogTestKey(9)
	cases := []struct {
		name   string
		entry  GlogTestEntry
		cred   func(GlogTestEntry) *glogCredential
		state  func(glogAppendState) glogAppendState
		hashes []string
		code   string
		charge bool
	}{
		{name: "no such log", state: func(s glogAppendState) glogAppendState { s.Log = nil; return s }, code: GlogUnknown, charge: true},
		{name: "a log that ended", state: func(s glogAppendState) glogAppendState { s.Log.State = "deleted"; return s }, code: GlogGone, charge: true},
		{name: "another token's signature", cred: func(e GlogTestEntry) *glogCredential {
			c := f.tokenCred(e)
			c.sigToken = ed25519.Sign(f.admin, e.AppendMsg)
			return c
		}, code: GlogBadSignature, charge: true},
		{name: "a token out of the set", state: func(s glogAppendState) glogAppendState { s.TokenInSet = false; return s }, code: GlogNotInSet, charge: true},
		{name: "a lost CAS", state: func(s glogAppendState) glogAppendState {
			s.Log.TailRev = 5
			s.AtRev = &glogEntryAt{Rev: 5, EntryHash: "another"}
			return s
		}, code: GlogStale, charge: true},
		{name: "a wrong prev_hash", state: func(s glogAppendState) glogAppendState { s.Log.TailHash = glogHex(GlogZero); return s }, code: GlogStale, charge: true},
		{name: "too few tokens", hashes: []string{}, code: GlogBudget},
		{name: "a spent token", state: func(s glogAppendState) glogAppendState { s.Spent["h0"] = true; return s }, code: GlogBudget, charge: true},
		{name: "an admin signature in clear by another key", entry: GlogBuild(f.clear(func(c *GlogClear) { c.Keys = true }), GlogClass16K, nil, other, nil),
			code: GlogBadAdmin, charge: true},
		{name: "an owner signature in clear by another key", entry: GlogBuild(f.clear(func(c *GlogClear) { c.Keys = true }), GlogClass16K, nil, nil, other),
			code: GlogBadOwner, charge: true},
	}
	for _, c := range cases {
		e := member
		if c.entry.Clear != "" {
			e = c.entry
		}
		cred := f.tokenCred(e)
		if c.cred != nil {
			cred = c.cred(e)
		}
		st := f.state()
		if c.state != nil {
			st = c.state(st)
		}
		h := hashes
		if c.hashes != nil {
			h = c.hashes
		}
		v := judgeGlogAppend(p, parsed(t, e), cred, st, h, glogDay)
		if v.code != c.code || v.chargeOne != (c.charge && len(h) > 0) {
			t.Errorf("%s: %q charge=%v, want %q charge=%v", c.name, v.code, v.chargeOne, c.code, c.charge)
		}
	}
	st := f.state()
	st.Log.TailRev = 9
	v := judgeGlogAppend(p, parsed(t, member), f.tokenCred(member), st, hashes, glogDay)
	if v.details["tail_rev"] != int64(9) || v.details["tail_hash"] != glogHex(f.tailHash) {
		t.Fatalf("GLOG_STALE carries the head: %v", v.details)
	}
	v = judgeGlogAppend(p, parsed(t, member), f.tokenCred(member), f.state(), []string{"h0"}, glogDay)
	if v.refused() || len(v.spend) != 1 || v.spend[0] != "h0" {
		t.Fatalf("a 16 KiB entry lands on one token: %+v", v)
	}
}

func TestGlogAppend_aByteIdenticalRetryIsTheEntryItLanded(t *testing.T) {
	f := newGlogFx()
	e := GlogBuild(f.clear(nil), GlogClass4K, nil, nil, nil)
	pe := parsed(t, e)
	st := f.state()
	st.Log.TailRev, st.Log.TailHash = 5, e.EntryHash
	st.AtRev = &glogEntryAt{Rev: 5, EntryHash: e.EntryHash, Receipt: "r"}
	st.Spent["h0"] = true // its tokens were spent when it landed
	v := judgeGlogAppend(GlogFakeCrypto{}, pe, f.tokenCred(e), st, []string{"h0"}, glogDay)
	// MUTATION: the duplicate judged after the spend check — a retry after a
	// lost answer is GLOG_BUDGET and the device rebuilds a landed change.
	if v.dedupe == nil || v.dedupe.Receipt != "r" || v.chargeOne {
		t.Fatalf("a retry is answered the receipt and spends nothing: %+v", v)
	}
}

func TestGlogAppend_theClearOpsNeedTheirKeys(t *testing.T) {
	f := newGlogFx()
	p := GlogFakeCrypto{}
	newAdmin, newOwner := GlogTestKey(4), GlogTestKey(5)
	needs := func(e GlogTestEntry) (string, bool) { return glogKeyNeeds(parsed(t, e)) }
	if code, ok := needs(GlogBuild(f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token) }), GlogClass64K, nil, nil, nil)); ok || code != GlogBadAdmin {
		t.Fatalf("a set without the admin key: %q", code)
	}
	if code, ok := needs(GlogBuild(f.clear(func(c *GlogClear) { c.Final = "move" }), GlogClass4K, nil, f.admin, nil)); ok || code != GlogBadOwner {
		t.Fatalf("a move under the admin key alone: %q", code)
	}
	// MUTATION: a delete back among the admin key's ops — an admin deletes the group.
	if code, ok := needs(GlogBuild(f.clear(func(c *GlogClear) { c.Final = "delete" }), GlogClass4K, nil, f.admin, nil)); ok || code != GlogBadOwner {
		t.Fatalf("only the owner deletes: %q", code)
	}
	if _, ok := needs(GlogBuild(f.clear(func(c *GlogClear) { c.Final = "delete" }), GlogClass4K, nil, nil, f.owner)); !ok {
		t.Fatal("the owner key deletes")
	}
	root := GlogBuild(f.clear(func(c *GlogClear) {
		c.Root = &GlogClearRoot{RootSeq: 1, PrevRootHash: GlogZero, AdminsCommit: GlogZero}
		c.Restate = true
	}), GlogClass4K, nil, f.admin, nil)
	if code, ok := needs(root); ok || code != GlogBadOwner {
		t.Fatalf("a root entry under the admin key: %q", code)
	}
	for name, c := range map[string]struct {
		e    GlogTestEntry
		code string
	}{
		"an admin key two ahead": {GlogBuild(f.clear(func(c *GlogClear) {
			c.Admin = &GlogClearAdmin{AdminGen: 2, AdminPubNext: GlogPubOf(newAdmin)}
		}), GlogClass4K, nil, f.admin, f.owner), GlogBadAdmin},
		"an owner key of the same generation": {GlogBuild(f.clear(func(c *GlogClear) {
			c.Owner = &GlogClearOwner{OwnerGen: 0, OwnerPubNext: GlogPubOf(newOwner), OwnerKemNext: GlogTestKem(1)}
		}), GlogClass4K, nil, f.admin, f.owner), GlogBadOwner},
		"a small-order next admin key": {GlogBuild(f.clear(func(c *GlogClear) {
			c.Admin = &GlogClearAdmin{AdminGen: 1, AdminPubNext: make([]byte, 32)}
		}), GlogClass4K, nil, f.admin, nil), GlogBadAdmin},
	} {
		if v := judgeGlogAppend(p, parsed(t, c.e), f.tokenCred(c.e), f.state(), GlogTestTokens("h", 1), glogDay); v.code != c.code {
			t.Errorf("%s: %q, want %q", name, v.code, c.code)
		}
	}
	small := make([]byte, 32)
	for name, s := range map[string]*GlogClearSet{
		"the same generation":  f.set(2, f.token),
		"a generation skipped": f.set(4, f.token),
		"no token":             {SetGen: 3, Tokens: nil, Wraps: nil, OwnerWrap: []byte{}},
		"a token twice":        f.set(3, f.token, f.token),
		"a small-order token":  {SetGen: 3, Tokens: [][]byte{small}, OwnerWrap: []byte{}},
	} {
		e := GlogBuild(f.clear(func(c *GlogClear) { c.Set = s }), GlogClass64K, nil, f.admin, nil)
		if v := judgeGlogAppend(p, parsed(t, e), f.tokenCred(e), f.state(), GlogTestTokens("h", 4), glogDay); v.code != GlogBadSet {
			t.Errorf("%s: %q, want GLOG_BAD_SET", name, v.code)
		}
	}
}

func TestGlogAppend_adminKeyRekeysArePaidByTheLogsDailyBound(t *testing.T) {
	f := newGlogFx()
	p := GlogFakeCrypto{}
	e := GlogBuild(f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token) }), GlogClass512K, []byte("removal"), f.admin, nil)
	st := f.state()
	st.AdminToday = GlogAdminRekeysPerDay - 1
	v := judgeGlogAppend(p, parsed(t, e), f.tokenCred(e), st, nil, glogDay)
	if v.refused() || !v.adminPaid || !v.countAdm || len(v.spend) != 0 {
		t.Fatalf("an admin-key rekey under the bound: %+v", v)
	}
	st.Log.TailRev = 6
	v = judgeGlogAppend(p, parsed(t, e), f.tokenCred(e), st, GlogTestTokens("h", 32), glogDay)
	if v.code != GlogStale || !v.countAdm || v.chargeOne {
		t.Fatalf("a stale admin-key rekey counts against the 64: %+v", v)
	}
	// MUTATION: counting before the admin signature verified — anyone with
	// the log id burns the admins' bound.
	bad := GlogBuild(f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token) }), GlogClass512K, nil, f.owner, nil)
	if v := judgeGlogAppend(p, parsed(t, bad), f.tokenCred(bad), f.state(), nil, glogDay); v.code != GlogBadAdmin || v.countAdm {
		t.Fatalf("a bad admin signature counts nothing: %+v", v)
	}
	st = f.state()
	st.AdminToday = GlogAdminRekeysPerDay
	if v := judgeGlogAppend(p, parsed(t, e), f.tokenCred(e), st, nil, glogDay); v.code != GlogBudget {
		t.Fatalf("past the bound a rekey without tokens: %+v", v)
	}
	v = judgeGlogAppend(p, parsed(t, e), f.tokenCred(e), st, GlogTestTokens("h", 32), glogDay)
	if v.refused() || v.adminPaid || len(v.spend) != 32 {
		t.Fatalf("past the bound a rekey spends its class: %+v", v)
	}
}

func TestGlogAppend_rootEntriesAreCappedWhenTheyLand(t *testing.T) {
	f := newGlogFx()
	e := GlogBuild(f.clear(func(c *GlogClear) {
		c.Set = f.set(3, f.token)
		c.Root = &GlogClearRoot{RootSeq: 2, PrevRootHash: GlogZero, AdminsCommit: GlogZero}
		c.Restate = true
	}), GlogClass64K, nil, nil, f.owner)
	cred := &glogCredential{ownerCall: &glogSignedMinute{}}
	st := f.state()
	st.RootToday = GlogRootEntriesPerDay - 1
	if v := judgeGlogAppend(GlogFakeCrypto{}, parsed(t, e), cred, st, nil, glogDay); v.refused() || len(v.spend) != 0 {
		t.Fatalf("an owner-key root entry lands without tokens: %+v", v)
	}
	st.RootToday = GlogRootEntriesPerDay
	v := judgeGlogAppend(GlogFakeCrypto{}, parsed(t, e), cred, st, nil, glogDay)
	if v.code != GlogBudget || v.details["reason"] != GlogBudgetRootEntries {
		t.Fatalf("the 21st root entry of a day: %+v", v)
	}
}

// --- create, slot put, box put judgements -------------------------------------------

func glogGenesis(f glogFx) GlogClear {
	return GlogClear{V: 1, LogID: f.logID, Rev: 0, PrevHash: GlogZero, Nonce: GlogTestNonce(1),
		Set:   f.set(0, f.token),
		Admin: &GlogClearAdmin{AdminGen: 0, AdminPubNext: GlogPubOf(f.admin)},
		Owner: &GlogClearOwner{OwnerGen: 0, OwnerPubNext: GlogPubOf(f.owner), OwnerKemNext: GlogTestKem(4)},
		Root:  &GlogClearRoot{RootSeq: 0, PrevRootHash: GlogZero, AdminsCommit: GlogZero}}
}

func TestGlogCreate_judgement(t *testing.T) {
	f := newGlogFx()
	p := GlogFakeCrypto{}
	g := GlogBuild(glogGenesis(f), GlogClass16K, nil, f.admin, f.owner)
	pe := parsed(t, g)
	if !glogGenesisHolds(pe) {
		t.Fatal("the genesis shape")
	}
	cred := f.tokenCred(g)
	empty := glogAppendState{Spent: map[string]bool{}}
	if v := judgeGlogCreate(p, pe, cred, empty, []string{"h0"}); v.refused() || len(v.spend) != 1 {
		t.Fatalf("a new log: %+v", v)
	}
	taken := glogAppendState{Log: &glogLogRow{GenesisHash: g.EntryHash, TailRev: 3, TailHash: "t"},
		AtRev: &glogEntryAt{EntryHash: g.EntryHash, Receipt: "r0"}, Spent: map[string]bool{"h0": true}}
	if v := judgeGlogCreate(p, pe, cred, taken, []string{"h0"}); v.dedupe == nil || v.dedupe.Receipt != "r0" {
		t.Fatalf("a byte-identical create is its genesis receipt: %+v", v)
	}
	taken.Log.GenesisHash = "other"
	if v := judgeGlogCreate(p, pe, cred, taken, []string{"h0"}); v.code != GlogStale || !v.chargeOne {
		t.Fatalf("another genesis at a taken id: %+v", v)
	}
	outsider := &glogCredential{tokenPub: GlogPubOf(f.admin), sigToken: ed25519.Sign(f.admin, g.AppendMsg)}
	if v := judgeGlogCreate(p, pe, outsider, empty, []string{"h0"}); v.code != GlogNotInSet {
		t.Fatalf("a token outside the first set appends genesis: %+v", v)
	}
	forged := &glogCredential{tokenPub: GlogPubOf(f.token), sigToken: ed25519.Sign(f.admin, g.AppendMsg)}
	if v := judgeGlogCreate(p, pe, forged, empty, []string{"h0"}); v.code != GlogBadSignature {
		t.Fatalf("a forged genesis append: %+v", v)
	}
	for name, c := range map[string]struct {
		e    GlogTestEntry
		code string
	}{
		"the owner key's signature by another": {GlogBuild(glogGenesis(f), GlogClass16K, nil, f.admin, f.admin), GlogBadOwner},
		"the admin key's signature by another": {GlogBuild(glogGenesis(f), GlogClass16K, nil, f.owner, f.owner), GlogBadAdmin},
	} {
		if v := judgeGlogCreate(p, parsed(t, c.e), f.tokenCred(c.e), empty, []string{"h0"}); v.code != c.code {
			t.Errorf("%s: %q", name, v.code)
		}
	}
	for i, mut := range []func(*GlogClear){
		func(c *GlogClear) { c.Rev = 1 },
		func(c *GlogClear) { c.Set = nil },
		func(c *GlogClear) { c.Root = nil },
		func(c *GlogClear) { c.EndsSelf = true },
		func(c *GlogClear) { c.Admin.AdminGen = 1 },
	} {
		c := glogGenesis(f)
		mut(&c)
		if glogGenesisHolds(parsed(t, GlogBuild(c, GlogClass16K, nil, f.admin, f.owner))) {
			t.Errorf("case %d is not a genesis", i)
		}
	}
	if glogGenesisHolds(parsed(t, GlogBuild(glogGenesis(f), GlogClass16K, nil, f.admin, nil))) {
		t.Error("a genesis the owner key did not sign")
	}
}

func TestGlogSlotPut_judgement(t *testing.T) {
	f := newGlogFx()
	logID := f.logID
	blob := bytes.Repeat([]byte{3}, GlogSlotBytes)
	bh := glogHex(glogH(blob))
	pub := GlogPubOf(f.token)
	sig := ed25519.Sign(f.token, GlogSlotMsg(logID, 2, 1, blob))
	st := func() glogSlotState {
		return glogSlotState{Log: f.row(), Slot: &glogSlotRow{PutCount: 1, BlobHash: "old", SetGen: 2}, TokenInSet: true, Spent: map[string]bool{}}
	}
	if v := judgeGlogSlotPut(logID, 2, 1, blob, bh, pub, sig, st(), []string{"h"}); v.refused() || len(v.spend) != 1 {
		t.Fatalf("a put at the expected count: %+v", v)
	}
	s := st()
	s.Slot.PutCount = 3
	v := judgeGlogSlotPut(logID, 2, 1, blob, bh, pub, sig, s, []string{"h"})
	if v.code != GlogSlotStale || v.details["put_count"] != int64(3) || !v.chargeOne {
		t.Fatalf("a lost slot CAS names the count: %+v", v)
	}
	s = st()
	s.Slot = &glogSlotRow{PutCount: 2, BlobHash: bh, Receipt: "sr", SetGen: 2}
	s.Spent["h"] = true
	if v := judgeGlogSlotPut(logID, 2, 1, blob, bh, pub, sig, s, []string{"h"}); v.dedupe == nil || v.dedupe.Receipt != "sr" {
		t.Fatalf("a retry of a landed put is its receipt: %+v", v)
	}
	for name, c := range map[string]struct {
		st   glogSlotState
		gen  int64
		sig  []byte
		code string
	}{
		"no such log":       {glogSlotState{Spent: map[string]bool{}}, 2, sig, GlogUnknown},
		"a forged put":      {st(), 2, ed25519.Sign(f.admin, GlogSlotMsg(logID, 2, 1, blob)), GlogBadSignature},
		"a token not in it": {func() glogSlotState { s := st(); s.TokenInSet = false; return s }(), 2, sig, GlogNotInSet},
		"the last set":      {st(), 1, ed25519.Sign(f.token, GlogSlotMsg(logID, 1, 1, blob)), GlogStale},
		"a spent token":     {func() glogSlotState { s := st(); s.Spent["h"] = true; return s }(), 2, sig, GlogBudget},
	} {
		if v := judgeGlogSlotPut(logID, c.gen, 1, blob, bh, pub, c.sig, c.st, []string{"h"}); v.code != c.code {
			t.Errorf("%s: %q, want %q", name, v.code, c.code)
		}
	}
}

func TestGlogBoxPut_judgement(t *testing.T) {
	f := newGlogFx()
	blob := bytes.Repeat([]byte{1}, 561)
	pub := GlogPubOf(f.token)
	sig := ed25519.Sign(f.token, GlogBoxPutMsg(f.logID, 2, blob))
	st := func() glogBoxState {
		return glogBoxState{Log: f.row(), TokenInSet: true, Spent: map[string]bool{}}
	}
	if v := judgeGlogBoxPut(f.logID, 2, blob, pub, sig, st(), []string{"h"}); v.refused() {
		t.Fatalf("a box put: %+v", v)
	}
	s := st()
	g := int64(2)
	s.HeldGen = &g
	if v := judgeGlogBoxPut(f.logID, 2, blob, pub, sig, s, []string{"h"}); v.dedupe == nil {
		t.Fatalf("a box that stands: %+v", v)
	}
	s = st()
	s.GenCount = GlogBoxesPerGen
	if v := judgeGlogBoxPut(f.logID, 2, blob, pub, sig, s, []string{"h"}); v.code != GlogBudget || v.details["reason"] != GlogBudgetBoxes {
		t.Fatalf("a generation at its bound: %+v", v)
	}
	if v := judgeGlogBoxPut(f.logID, 2, blob, pub, ed25519.Sign(f.admin, GlogBoxPutMsg(f.logID, 2, blob)), st(), []string{"h"}); v.code != GlogBadSignature {
		t.Fatalf("a forged box put: %+v", v)
	}
}

// At most four full checkpoints a log a UTC day, judged after
// every signature in clear verified, counted when one lands; the owner key's
// are neither refused nor counted (its repair is never starved).
func TestGlogAppend_fullCheckpointsAreBoundedPerDay(t *testing.T) {
	f := newGlogFx()
	p := GlogFakeCrypto{}
	fullBy := func(admin, owner ed25519.PrivateKey) GlogTestEntry {
		return GlogBuild(f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token); c.Full = true }), GlogClass1M, nil, admin, owner)
	}
	full := fullBy(f.admin, nil)
	tokens := GlogTestTokens("h", GlogWriteTokensFor(GlogClass1M))
	st := f.state()
	st.AdminToday = GlogAdminRekeysPerDay // past the admin key's 64: paid with tokens
	st.FullToday = GlogFullCheckpointsPerDay - 1
	if v := judgeGlogAppend(p, parsed(t, full), f.tokenCred(full), st, tokens, glogDay); v.refused() || !v.countFull || len(v.spend) != len(tokens) {
		t.Fatalf("the day's fourth full checkpoint: %+v", v)
	}
	st.FullToday = GlogFullCheckpointsPerDay
	v := judgeGlogAppend(p, parsed(t, full), f.tokenCred(full), st, tokens, glogDay)
	// MUTATION: the bound dropped — a rogue admin lands 2 MiB entries all day.
	if v.code != GlogBudget || v.details["reason"] != GlogBudgetFullCheckpoints || !v.chargeOne {
		t.Fatalf("the fifth: %+v", v)
	}
	adminPaid := f.state()
	adminPaid.FullToday = GlogFullCheckpointsPerDay
	if v := judgeGlogAppend(p, parsed(t, full), f.tokenCred(full), adminPaid, nil, glogDay); v.code != GlogBudget || !v.countAdm || v.chargeOne {
		t.Fatalf("an admin-paid fifth counts against the 64, spends nothing: %+v", v)
	}
	// MUTATION: the owner key's full checkpoint refused — four junk checkpoints
	// by a rogue admin block the owner's repair for the day.
	owners := fullBy(nil, f.owner)
	if v := judgeGlogAppend(p, parsed(t, owners), f.tokenCred(owners), st, tokens, glogDay); v.refused() || v.countFull {
		t.Fatalf("the owner key's full checkpoint: %+v", v)
	}
	light := GlogBuild(f.clear(func(c *GlogClear) { c.Set = f.set(3, f.token) }), GlogClass512K, nil, f.admin, nil)
	if v := judgeGlogAppend(p, parsed(t, light), f.tokenCred(light), st, GlogTestTokens("h", 32), glogDay); v.refused() || v.countFull {
		t.Fatalf("a light rekey is no full checkpoint: %+v", v)
	}
	// MUTATION: the bound judged before the admin signature — anyone holding
	// the log id is told the admins' count, or a forged one is charged as budget.
	forged := fullBy(f.owner, nil)
	if v := judgeGlogAppend(p, parsed(t, forged), f.tokenCred(forged), st, tokens, glogDay); v.code != GlogBadAdmin || v.countFull {
		t.Fatalf("a forged admin signature: %+v", v)
	}
}
