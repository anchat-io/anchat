//go:build !wasip1

package oramahost

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"strconv"
	"strings"
)

// Test support for the group log (glog*.go): keys, entries padded to a class,
// a fake VOPRF family, and the rows the reads answer. Shared by oramahost's own
// tests and each group-log function's.

// GlogTestSecrets sets both secrets of a namespace that runs the log.
func GlogTestSecrets() {
	Host.Secrets[GlogOprfSeedSecret] = strings.Repeat("ab", 32)
	Host.Secrets[GlogReceiptKeySecret] = strings.Repeat("cd", 32)
}

// GlogTestReceiptPub is the receipt key's public half under GlogTestSecrets.
func GlogTestReceiptPub() ed25519.PublicKey {
	seed, _ := glogSecretHex(strings.Repeat("cd", 32), "", "")
	return ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey)
}

// GlogTestKey is a deterministic Ed25519 key from one byte.
func GlogTestKey(b byte) ed25519.PrivateKey {
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = b
	}
	return ed25519.NewKeyFromSeed(seed)
}

// GlogPubHex is a key's public half as the wire writes it.
func GlogPubHex(k ed25519.PrivateKey) string { return glogHex(k.Public().(ed25519.PublicKey)) }

// GlogTestLogID is a log id of one repeated byte.
func GlogTestLogID(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

// GlogZero is 32 zero bytes (genesis's prev_hash and prev_root_hash).
var GlogZero = make([]byte, 32)

// GlogTestNonce is a nonce of one repeated byte.
func GlogTestNonce(b byte) []byte { return bytes.Repeat([]byte{b}, GlogNonceBytes) }

// GlogTestKem is an owner_kem_next of one repeated byte.
func GlogTestKem(b byte) []byte { return bytes.Repeat([]byte{b}, GlogOwnerKemBytes) }

// GlogPubOf is a key's public half.
func GlogPubOf(k ed25519.PrivateKey) []byte { return k.Public().(ed25519.PublicKey) }

// GlogTestEntry is an entry padded to its class, on the wire, with what a test
// asserts.
type GlogTestEntry struct {
	Clear, Sealed, Removal    string // base64, as the request carries them
	ClearRaw, Body, SealedRaw []byte
	RemovalRaw                []byte
	EntryHash                 string
	AppendMsg                 []byte
}

// GlogBuild seals c's clear column — the body signed by admin and owner when
// given — and pads sealed so that clear ‖ sealed ‖ removal is exactly class
// bytes (glogWire.ts assembleEntry: the clear's length does not move with
// sealed_len, a fixed u32).
func GlogBuild(c GlogClear, class int, removal []byte, admin, owner ed25519.PrivateKey) GlogTestEntry {
	sig := func(k ed25519.PrivateKey, msg func([]byte) []byte, body []byte) []byte {
		if k == nil {
			return nil
		}
		return ed25519.Sign(k, msg(body))
	}
	c.SealedLen = 0
	probe := EncodeGlogClearWire(EncodeGlogClearBody(c), sig(admin, GlogAdminSigMsg, nil), sig(owner, GlogOwnerSigMsg, nil))
	c.SealedLen = uint32(class - len(probe) - len(removal))
	body := EncodeGlogClearBody(c)
	wire := EncodeGlogClearWire(body, sig(admin, GlogAdminSigMsg, body), sig(owner, GlogOwnerSigMsg, body))
	if len(wire) != len(probe) {
		panic("GlogBuild: the clear moved with sealed_len")
	}
	sealed := make([]byte, c.SealedLen)
	e := GlogTestEntry{Clear: glogB64Enc(wire), Sealed: glogB64Enc(sealed), ClearRaw: wire, Body: body, SealedRaw: sealed,
		RemovalRaw: removal, EntryHash: glogHex(GlogEntryHash(c.LogID, c.Rev, c.PrevHash, wire, sealed, removal)),
		AppendMsg: GlogAppendMsg(c.LogID, c.Rev, c.PrevHash, wire, sealed, removal)}
	if removal != nil {
		e.Removal = glogB64Enc(removal)
	}
	return e
}

// GlogSignB64 signs msg and answers the signature as the wire writes it.
func GlogSignB64(k ed25519.PrivateKey, msg []byte) string { return glogB64Enc(ed25519.Sign(k, msg)) }

// GlogFakeCrypto is a VOPRF family for tests: a token is the JSON string of its
// own spent hash (any other JSON is malformed), and every token is genuine
// unless Refusal says otherwise. The set check is GlogValidPublicKey (the real
// prime-order check is introvoprf's, tested there).
type GlogFakeCrypto struct {
	Refusal string
	Current int64
	Asked   *[]string // the labels asked, when set
}

func (f GlogFakeCrypto) RedeemGlogTokens(_ []byte, label string, raw [][]byte, _ int64) ([]string, string, int64) {
	if f.Asked != nil {
		*f.Asked = append(*f.Asked, label)
	}
	if f.Refusal != "" {
		return nil, f.Refusal, f.Current
	}
	out := make([]string, len(raw))
	for i, r := range raw {
		if err := json.Unmarshal(r, &out[i]); err != nil || out[i] == "" {
			return nil, "VALIDATION_FAILED", 0
		}
	}
	return out, "", 0
}

func (GlogFakeCrypto) CheckGlogSetKey(key []byte) bool { return GlogValidPublicKey(key) }

// GlogTestTokens are n fake tokens named prefix-0 … prefix-(n-1).
func GlogTestTokens(prefix string, n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = prefix + "-" + strconv.Itoa(i)
	}
	return out
}

// GlogLogRowOf is the row a read of glogLogSQL answers for a live log.
func GlogLogRowOf(logID string, owner, admin ed25519.PrivateKey, tailRev int64, tailHash string, setGen int64) map[string]interface{} {
	return map[string]interface{}{
		"log_id": logID, "state": "live", "genesis_clear": "Z2Vu", "genesis_hash": "g",
		"owner_pub": GlogPubHex(owner), "owner_gen": 0, "admin_pub": GlogPubHex(admin), "admin_gen": 0,
		"tail_rev": tailRev, "tail_hash": tailHash, "set_gen": setGen, "oldest_rev": 0,
	}
}
