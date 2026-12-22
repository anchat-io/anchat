package oramahost

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"strconv"
)

// THE PRIVATE GROUP LOG ON THE SERVER.
//
// A private group is an ordered log of opaque entries. Its functions
// (group-log-*) are public: there is no session and no caller, and they believe
// what a request proves — a signature by a write token of the current set, by
// the admin key, by the owner key — and they are paid with blind VOPRF tokens
// (or, for the owner key and the admin key's rekeys, by per-log bounds). They
// hold no account, device, conversation or door, and they never read `sealed`
// or `removal_sealed`. What they read is the CLEAR half of an entry, which says
// which kind of change it is, and they apply what it says: a new set of
// tokens, a new admin or owner key, the end of a token, the log's end.
//
// THE WIRE IS THE CLIENT'S: src/data/crypto/v2/glogWire.ts. This
// file is its Go reading, byte for byte, held to the vectors
// tests/vectors/glog-wire.json, which tests/specs/glog-wire-vectors.test.ts
// writes from glogWire.ts itself:
//   - the clear half is canonicalBytes frames (a 4-byte big-endian length, then
//     the bytes; a number as its decimal text) in a fixed order, each optional
//     section once, by its tag; the stored `clear` column wraps that body with
//     the admin and owner signatures, so entry_hash and the receipt cover them;
//   - H is SHA-256; an integer inside a hashed message is u64 big-endian; an
//     absent removal_sealed hashes as the empty string.
// On the JSON wire a 32-byte value (log id, hash, public key) is 64 lowercase
// hex characters; a signature, a blob and an entry's halves standard base64.
//
// glogcred.go holds the credentials and the secrets, glogsql.go the
// statements, and the handlers are glogappend.go, glogread.go, glogwrite.go,
// glogindex.go and glogprune.go; each function's main calls one of them. The
// prune deletes no log (no group is ever deleted for being idle).
//
// LOGGING: steps only. Never a log id, a token, a key, a hash or a size: a log
// id beside a time is a timeline of one group.

// Protocol labels (glogWire.ts): changing one is a new version, never an edit.
const (
	GlogClearLabel       = "anchat-glog-clear-v1"
	GlogClearWireLabel   = "anchat-glog-clear-wire-v1"
	GlogAppendLabel      = "anchat-glog-append-v1"
	GlogEntryHashLabel   = "anchat-glog-entry-hash-v1"
	GlogReceiptLabel     = "anchat-glog-receipt-v1"
	GlogSlotLabel        = "anchat-glog-slot-v1"
	GlogSlotReceiptLabel = "anchat-glog-slot-receipt-v1"
	GlogBoxPutLabel      = "anchat-glog-box-put-v1"
	GlogAdminSigLabel    = "anchat-glog-admin-sig-v1"
	GlogOwnerSigLabel    = "anchat-glog-owner-sig-v1"
	GlogOwnerCallLabel   = "anchat-glog-owner-call-v1"
)

// Labels this server adds where glogWire.ts defines no message (each needed:
// see the report). The request hashes of the owner key's READS bind what the
// read asks to the signature; the index messages are the group
// index's (glogindex.go).
const (
	GlogReadReqLabel      = "anchat-glog-read-req-v1"
	GlogSlotIndexReqLabel = "anchat-glog-slot-index-req-v1"
	GlogSlotGetReqLabel   = "anchat-glog-slot-get-req-v1"
	GlogIndexReadLabel    = "anchat-glog-index-read-v1"
	GlogIndexClaimLabel   = "anchat-glog-index-claim-v1"
	GlogIndexPruneLabel   = "anchat-glog-index-prune-v1"
	GlogChangeMarkLabel   = "anchat-glog-change-mark-v1"
)

// The function names an owner-key call signs: exactly the functions.
const (
	GlogFnAppend    = "group-log-append"
	GlogFnRead      = "group-log-read"
	GlogFnSlotIndex = "group-log-slot-index"
	GlogFnSlotGet   = "group-log-slot-get"
)

// Refusals by name ("two facts never share one answer"; the client's
// GlogRefusalCode). GLOG_MALFORMED is the client's name for a clear
// half that does not parse.
const (
	GlogStale        = "GLOG_STALE"
	GlogNotInSet     = "GLOG_NOT_IN_SET"
	GlogBadSignature = "GLOG_BAD_SIGNATURE"
	GlogBadAdmin     = "GLOG_BAD_ADMIN"
	GlogBadOwner     = "GLOG_BAD_OWNER"
	GlogBadSet       = "GLOG_BAD_SET"
	GlogSlotStale    = "GLOG_SLOT_STALE"
	GlogTooLarge     = "GLOG_TOO_LARGE"
	GlogGone         = "GLOG_GONE"
	GlogUnknown      = "GLOG_UNKNOWN"
	GlogBudget       = "GLOG_BUDGET"
	GlogKeyDay       = "GLOG_KEY_DAY"
	GlogReplay       = "GLOG_REPLAY"
	GlogClock        = "GLOG_CLOCK"
	GlogMalformed    = "GLOG_MALFORMED"
	// GlogInternal is the function's OWN failure, said where the code can tell
	// that nothing of the call landed (no commit was sent, or the commit's guard
	// did not hold): the system's randomness, the token family answering
	// something it may not, a commit lost twice to races, a row the log must
	// hold and does not. Its details name the `reason`. Apart from
	// SERVER_ERROR / STORAGE_ERROR, which the client cannot tell from a request
	// lost on the way (a commit that may have landed): two facts, two names.
	GlogInternal = "GLOG_INTERNAL"
)

// The reasons a GLOG_INTERNAL carries.
const (
	GlogInternalRandomness   = "randomness"
	GlogInternalRedeem       = "redeem"
	GlogInternalRaced        = "raced"
	GlogInternalGenesis      = "genesis_missing"
	GlogInternalFinalMissing = "final_missing"
	GlogInternalIndexFacts   = "index_facts"
	// An ended log keeps more owner-change entries than a GLOG_GONE carries
	// (GlogOwnerChainMax): answered by name, never a chain cut short.
	GlogInternalOwnerChain = "owner_chain_too_long"
)

// The reasons a GLOG_BUDGET carries: which budget it was.
const (
	GlogBudgetTokens          = "tokens"
	GlogBudgetOwnerCalls      = "owner_calls"
	GlogBudgetRootEntries     = "root_entries"
	GlogBudgetBoxes           = "boxes"
	GlogBudgetFullCheckpoints = "full_checkpoints"
)

// The sizes (glogWire.ts). An entry's WHOLE bytes (the
// stored clear, sealed and removal_sealed together) are exactly one class.
const (
	GlogClass4K   = 4 << 10
	GlogClass16K  = 16 << 10
	GlogClass64K  = 64 << 10
	GlogClass256K = 256 << 10
	GlogClass512K = 512 << 10
	GlogClass1M   = 1 << 20
	GlogClass2M   = 2 << 20

	// GlogRekeyMaxClass: an entry with a set that carries a FULL checkpoint
	// (`clear.full`; glogWire.ts GLOG_MAX_CLASS_SET).
	GlogRekeyMaxClass = GlogClass2M
	// GlogLightRekeyMaxClass: an entry with a set and no `full` (a light rekey; glogWire.ts GLOG_MAX_CLASS_LIGHT_SET).
	GlogLightRekeyMaxClass = GlogClass512K
	// GlogEntryMaxClass: every entry without a set (GLOG_MAX_CLASS_NO_SET).
	GlogEntryMaxClass = GlogClass256K
	// GlogSlotBytes: a slot holds only its member's own record.
	GlogSlotBytes = GlogClass16K
	// GlogBoxMaxBytes: one door or rejoin box (561 B and about 1.7 KiB).
	GlogBoxMaxBytes = 4 << 10
	// GlogBoxesPerGen: boxes a log keeps per set generation (every pair of a
	// 256-member set once).
	GlogBoxesPerGen = 65536
	// GlogTokenUnit: one write token per started 16 KiB stored.
	GlogTokenUnit = 16 << 10
	// GlogPageBytes: a read page's entries, beyond its first whole one.
	GlogPageBytes = 512 << 10
	// GlogPageMaxEntries bounds a page's rows whatever their size.
	GlogPageMaxEntries = 256
	// GlogMaxSetTokens: the set of a private group, members and invitees
	// together (GROUP_MAX_MEMBERS).
	GlogMaxSetTokens = PrivateGroupMaxMembers
	// GlogSlotGetMax: blobs one slot read names.
	GlogSlotGetMax = 16
	// GlogBoxGetMax / GlogBoxIndexPage: a box read and an index page.
	GlogBoxGetMax    = 64
	GlogBoxIndexPage = 1024
	// GlogNonceBytes: clear.nonce.
	GlogNonceBytes = 24
	// GlogOwnerKemBytes: owner_kem_next, X25519 32 ‖ ML-KEM-768 1184.
	GlogOwnerKemBytes = 32 + 1184
	// glogParseMaxCount bounds a count the decoder reads before it allocates; a
	// set above 256 parses and is GLOG_BAD_SET, anything beyond this is
	// malformed.
	glogParseMaxCount = 4096
)

// The per-log bounds.
const (
	GlogOwnerCallsPerMinute = 60
	GlogOwnerCallsPerDay    = 2000
	GlogRootEntriesPerDay   = 20
	GlogAdminRekeysPerDay   = 64
	// GlogFullCheckpointsPerDay: landed entries carrying `clear.full` a log
	// takes a UTC day (each up to 2 MiB, which every member downloads). An
	// entry the owner key signs is neither refused nor counted: the owner's
	// repair (a root entry, its restate a full checkpoint) must not be starved
	// by a rogue admin's four ("cannot exhaust the repair").
	GlogFullCheckpointsPerDay = 4
	// GlogClockSkewMin: an owner-key or index call's minute is taken within one
	// minute of the server's.
	GlogClockSkewMin = 1
	// GlogReplayKeepMin: a taken signature is kept longer than the span it is
	// accepted in.
	GlogReplayKeepMin = 4
)

// The prune (glogprune.go): entries go below a rekey this many days
// old. No log is ever dropped, live or ended.
const GlogPruneAfterDays = 30

var glogEntryClasses = [...]int{GlogClass4K, GlogClass16K, GlogClass64K, GlogClass256K, GlogClass512K, GlogClass1M, GlogClass2M}

// GlogClassOf reports whether n is exactly one of the classes.
func GlogClassOf(n int) bool {
	for _, c := range glogEntryClasses {
		if n == c {
			return true
		}
	}
	return false
}

// GlogWriteTokensFor is what storing n bytes costs: one write token per
// started 16 KiB, at least one.
func GlogWriteTokensFor(n int) int {
	t := (n + GlogTokenUnit - 1) / GlogTokenUnit
	if t < 1 {
		return 1
	}
	return t
}

// GlogDayOf is the UTC day of a unix time in ms (the VOPRF family's day).
func GlogDayOf(ms int64) int64 { return ms / 86400000 }

func glogH(b []byte) []byte {
	s := sha256.Sum256(b)
	return s[:]
}

func glogU64(v int64) []byte {
	var b [8]byte
	binary.BigEndian.PutUint64(b[:], uint64(v))
	return b[:]
}

func glogCat(parts ...[]byte) []byte {
	n := 0
	for _, p := range parts {
		n += len(p)
	}
	out := make([]byte, 0, n)
	for _, p := range parts {
		out = append(out, p...)
	}
	return out
}

// --- the hashed messages (glogWire.ts) ---------------------------------------

func glogPartHashes(logID []byte, rev int64, prevHash, clear, sealed, removal []byte) []byte {
	return glogCat(logID, glogU64(rev), prevHash, glogH(clear), glogH(sealed), glogH(removal))
}

// GlogAppendMsg is appendMessage: what a write token signs to append.
func GlogAppendMsg(logID []byte, rev int64, prevHash, clear, sealed, removal []byte) []byte {
	return glogCat([]byte(GlogAppendLabel), glogPartHashes(logID, rev, prevHash, clear, sealed, removal))
}

// GlogEntryHash is entryHash: the entry's identity and the next prev_hash.
func GlogEntryHash(logID []byte, rev int64, prevHash, clear, sealed, removal []byte) []byte {
	return glogH(glogCat([]byte(GlogEntryHashLabel), glogPartHashes(logID, rev, prevHash, clear, sealed, removal)))
}

// GlogReceiptMsg is receiptMessage: what the receipt key signs for an entry.
func GlogReceiptMsg(logID []byte, rev int64, entryHash []byte) []byte {
	return glogCat([]byte(GlogReceiptLabel), logID, glogU64(rev), entryHash)
}

// GlogSlotMsg is slotMessage: what a write token signs to put its slot.
func GlogSlotMsg(logID []byte, setGen, expectedPutCount int64, blob []byte) []byte {
	return glogCat([]byte(GlogSlotLabel), logID, glogU64(setGen), glogU64(expectedPutCount), glogH(blob))
}

// GlogSlotReceiptMsg is slotReceiptMessage.
func GlogSlotReceiptMsg(logID, tokenPub []byte, setGen, putCount int64, blobHash []byte) []byte {
	return glogCat([]byte(GlogSlotReceiptLabel), logID, tokenPub, glogU64(setGen), glogU64(putCount), blobHash)
}

// GlogBoxPutMsg is boxPutMessage: what a write token signs to put one box.
func GlogBoxPutMsg(logID []byte, setGen int64, blob []byte) []byte {
	return glogCat([]byte(GlogBoxPutLabel), logID, glogU64(setGen), glogH(blob))
}

// GlogBoxID is boxIdOf: a box is addressed by the hash of its bytes.
func GlogBoxID(blob []byte) []byte { return glogH(blob) }

// GlogAdminSigMsg / GlogOwnerSigMsg are adminSigMessage / ownerSigMessage:
// over H(clear body), each under its own label.
func GlogAdminSigMsg(body []byte) []byte { return glogCat([]byte(GlogAdminSigLabel), glogH(body)) }
func GlogOwnerSigMsg(body []byte) []byte { return glogCat([]byte(GlogOwnerSigLabel), glogH(body)) }

// GlogOwnerCallMsg is ownerCallMessage: label ‖ canonicalBytes([function]) ‖
// log_id ‖ request_hash ‖ minute ‖ counter. request_hash is H(appendMessage)
// for an append, H(GlogReadReq / GlogSlotIndexReq / GlogSlotGetReq) for a read.
func GlogOwnerCallMsg(function string, logID, requestHash []byte, minute, counter int64) []byte {
	return glogCat([]byte(GlogOwnerCallLabel), CanonicalBytes(function), logID, requestHash, glogU64(minute), glogU64(counter))
}

// GlogReadReq is an owner read's request: label ‖ log_id ‖ since_rev ‖
// u8(want_kept) ‖ kept_from_rev. Its hash is the owner call's request_hash.
func GlogReadReq(logID []byte, sinceRev int64, wantKept bool, keptFromRev int64) []byte {
	k := byte(0)
	if wantKept {
		k = 1
	}
	return glogCat([]byte(GlogReadReqLabel), logID, glogU64(sinceRev), []byte{k}, glogU64(keptFromRev))
}

// GlogSlotIndexReq is an owner slot-index read's request.
func GlogSlotIndexReq(logID []byte) []byte { return glogCat([]byte(GlogSlotIndexReqLabel), logID) }

// GlogSlotGetReq is an owner slot read's request: label ‖ log_id ‖ each hash.
func GlogSlotGetReq(logID []byte, blobHashes [][]byte) []byte {
	parts := [][]byte{[]byte(GlogSlotGetReqLabel), logID}
	return glogCat(append(parts, blobHashes...)...)
}

// GlogIndexReadMsg is what the index key signs to read a page:
// label ‖ index_id ‖ page ‖ minute ‖ counter.
func GlogIndexReadMsg(indexID []byte, page, minute, counter int64) []byte {
	return glogCat([]byte(GlogIndexReadLabel), indexID, glogU64(page), glogU64(minute), glogU64(counter))
}

// GlogIndexClaimMsg is what the index key signs at the first put, pinning the
// index to the account: label ‖ account id (UTF-8, last).
func GlogIndexClaimMsg(userID string) []byte {
	return glogCat([]byte(GlogIndexClaimLabel), []byte(userID))
}

// GlogIndexPruneMsg is what the index key signs to delete entries of its index: label ‖ index_id ‖ u64(n) ‖ entry_id 1 … n (32 bytes each, in the
// request's order) ‖ minute ‖ counter.
func GlogIndexPruneMsg(indexID []byte, entryIDs [][]byte, minute, counter int64) []byte {
	parts := [][]byte{[]byte(GlogIndexPruneLabel), indexID, glogU64(int64(len(entryIDs)))}
	parts = append(parts, entryIDs...)
	parts = append(parts, glogU64(minute), glogU64(counter))
	return glogCat(parts...)
}

// --- the JSON wire's values ----------------------------------------------------

// GlogHex32 decodes 64 lowercase hex characters.
func GlogHex32(s string) ([]byte, bool) {
	if len(s) != 64 {
		return nil, false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return nil, false
		}
	}
	b, err := hex.DecodeString(s)
	return b, err == nil
}

// glogB64 decodes standard base64 in its one spelling, non-empty, at most max
// bytes (bounded by the text's length before it decodes).
func glogB64(s string, max int) ([]byte, bool) {
	if s == "" || len(s) > (max+2)/3*4 {
		return nil, false
	}
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil || len(b) == 0 || len(b) > max || base64.StdEncoding.EncodeToString(b) != s {
		return nil, false
	}
	return b, true
}

func glogSig(s string) ([]byte, bool) {
	b, ok := glogB64(s, ed25519SignatureBytes)
	return b, ok && len(b) == ed25519SignatureBytes
}

func glogHex(b []byte) string    { return hex.EncodeToString(b) }
func glogB64Enc(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

// GlogValidPublicKey: 32 bytes, a canonical encoding, not of small order — the
// key checks VerifyEd25519Strict makes before it verifies.
func GlogValidPublicKey(b []byte) bool {
	return len(b) == ed25519PublicBytes && canonicalPointEncoding(b) && !smallOrderEncoding(b)
}

// glogVerify is VerifyEd25519Strict under a key kept as hex.
func glogVerify(pubHex string, msg, sig []byte) bool {
	pub, ok := GlogHex32(pubHex)
	if !ok || sig == nil {
		return false
	}
	return VerifyEd25519Strict(sig, msg, pub)
}

// --- the clear half (glogWire.ts encodeClearBody / encodeClearWire) -------------

// GlogClear is an entry's clear body, decoded.
type GlogClear struct {
	V         int64
	LogID     []byte
	Rev       int64
	PrevHash  []byte
	Nonce     []byte
	SealedLen uint32
	Set       *GlogClearSet
	// Full: the rekey carries a FULL checkpoint, so it may use
	// the 2 MiB class. Only beside Set: a `full` without `set` is malformed.
	Full     bool
	Admin    *GlogClearAdmin
	Owner    *GlogClearOwner
	Root     *GlogClearRoot
	Restate  bool
	EndsSelf bool
	Keys     bool
	Final    string // "", "delete" or "move"
}

// GlogClearSet is a rekey: the next set's generation and tokens, the members'
// wraps, and the owner's wrap (empty when the log has none to wrap to).
type GlogClearSet struct {
	SetGen    int64
	Tokens    [][]byte
	Wraps     [][]byte
	OwnerWrap []byte
}

// GlogClearAdmin rotates the admin key (genesis: sets it, gen 0).
type GlogClearAdmin struct {
	AdminGen     int64
	AdminPubNext []byte
}

// GlogClearOwner rotates the owner key (genesis: sets it, gen 0).
type GlogClearOwner struct {
	OwnerGen     int64
	OwnerPubNext []byte
	OwnerKemNext []byte // X25519 32 ‖ ML-KEM-768 1184
}

// GlogClearRoot chains root entries.
type GlogClearRoot struct {
	RootSeq      int64
	PrevRootHash []byte
	AdminsCommit []byte
}

// EncodeGlogClearBody is encodeClearBody.
func EncodeGlogClearBody(c GlogClear) []byte {
	var sl [4]byte
	binary.BigEndian.PutUint32(sl[:], c.SealedLen)
	f := []interface{}{GlogClearLabel, c.V, c.LogID, c.Rev, c.PrevHash, c.Nonce, sl[:]}
	if s := c.Set; s != nil {
		f = append(f, "set", s.SetGen, len(s.Tokens))
		for _, t := range s.Tokens {
			f = append(f, t)
		}
		f = append(f, len(s.Wraps))
		for _, w := range s.Wraps {
			f = append(f, w)
		}
		f = append(f, glogOrEmpty(s.OwnerWrap))
	}
	if c.Full {
		f = append(f, "full")
	}
	if a := c.Admin; a != nil {
		f = append(f, "admin", a.AdminGen, a.AdminPubNext)
	}
	if o := c.Owner; o != nil {
		f = append(f, "owner", o.OwnerGen, o.OwnerPubNext, o.OwnerKemNext)
	}
	if r := c.Root; r != nil {
		f = append(f, "root", r.RootSeq, r.PrevRootHash, r.AdminsCommit)
	}
	if c.Restate {
		f = append(f, "restate")
	}
	if c.EndsSelf {
		f = append(f, "ends_self")
	}
	if c.Keys {
		f = append(f, "keys")
	}
	if c.Final != "" {
		f = append(f, "final", c.Final)
	}
	return CanonicalBytes(f...)
}

func glogOrEmpty(b []byte) []byte {
	if b == nil {
		return []byte{}
	}
	return b
}

// EncodeGlogClearWire is encodeClearWire: the stored clear column.
func EncodeGlogClearWire(body, sigAdmin, sigOwner []byte) []byte {
	return CanonicalBytes(GlogClearWireLabel, body, glogOrEmpty(sigAdmin), glogOrEmpty(sigOwner))
}

// glogFrames reads canonicalBytes frames: exactly the frames, nothing more.
func glogFrames(b []byte) ([][]byte, bool) {
	var out [][]byte
	for o := 0; o < len(b); {
		if o+4 > len(b) {
			return nil, false
		}
		n := int(binary.BigEndian.Uint32(b[o : o+4]))
		o += 4
		if n > len(b)-o {
			return nil, false
		}
		out = append(out, b[o:o+n])
		o += n
	}
	return out, true
}

// glogReader walks frames; any misstep sets bad and every later read is empty.
type glogReader struct {
	f   [][]byte
	i   int
	bad bool
}

func (r *glogReader) more() bool { return !r.bad && r.i < len(r.f) }

func (r *glogReader) bytes(n int) []byte {
	if r.bad || r.i >= len(r.f) || (n >= 0 && len(r.f[r.i]) != n) {
		r.bad = true
		return nil
	}
	b := r.f[r.i]
	r.i++
	return b
}

func (r *glogReader) str() string { return string(r.bytes(-1)) }

// num reads a decimal integer frame: "0" or no leading zero, at most 2^53-1
// (the client's safe integer).
func (r *glogReader) num() int64 {
	s := r.str()
	if r.bad || s == "" || len(s) > 16 || (len(s) > 1 && s[0] == '0') {
		r.bad = true
		return 0
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			r.bad = true
			return 0
		}
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n > 1<<53-1 {
		r.bad = true
		return 0
	}
	return n
}

var glogTagOrder = map[string]int{"set": 0, "full": 1, "admin": 2, "owner": 3, "root": 4, "restate": 5, "ends_self": 6, "keys": 7, "final": 8}

// decodeGlogClearBody is decodeClearBody, strict: a body that does not
// re-encode to its own bytes is refused (one clear, one spelling). A set of
// more than 256 tokens parses (it is GLOG_BAD_SET, judged on the log). `full`
// comes right after `set` and only with it (glogWire.ts: "full without set").
func decodeGlogClearBody(b []byte) (GlogClear, bool) {
	frames, ok := glogFrames(b)
	if !ok {
		return GlogClear{}, false
	}
	r := &glogReader{f: frames}
	if r.str() != GlogClearLabel {
		return GlogClear{}, false
	}
	c := GlogClear{V: r.num(), LogID: r.bytes(32), Rev: r.num(), PrevHash: r.bytes(32), Nonce: r.bytes(GlogNonceBytes)}
	if sl := r.bytes(4); sl != nil {
		c.SealedLen = binary.BigEndian.Uint32(sl)
	}
	if c.V != 1 {
		return GlogClear{}, false
	}
	last := -1
	for r.more() {
		tag := r.str()
		at, known := glogTagOrder[tag]
		if !known || at <= last {
			return GlogClear{}, false
		}
		last = at
		switch tag {
		case "set":
			s := &GlogClearSet{SetGen: r.num()}
			n := r.num()
			if n > glogParseMaxCount {
				return GlogClear{}, false
			}
			for i := int64(0); i < n && !r.bad; i++ {
				s.Tokens = append(s.Tokens, r.bytes(32))
			}
			m := r.num()
			if m > glogParseMaxCount {
				return GlogClear{}, false
			}
			for i := int64(0); i < m && !r.bad; i++ {
				s.Wraps = append(s.Wraps, r.bytes(-1))
			}
			s.OwnerWrap = r.bytes(-1)
			c.Set = s
		case "full":
			if c.Set == nil {
				return GlogClear{}, false
			}
			c.Full = true
		case "admin":
			c.Admin = &GlogClearAdmin{AdminGen: r.num(), AdminPubNext: r.bytes(32)}
		case "owner":
			c.Owner = &GlogClearOwner{OwnerGen: r.num(), OwnerPubNext: r.bytes(32), OwnerKemNext: r.bytes(GlogOwnerKemBytes)}
		case "root":
			c.Root = &GlogClearRoot{RootSeq: r.num(), PrevRootHash: r.bytes(32), AdminsCommit: r.bytes(32)}
		case "restate":
			c.Restate = true
		case "ends_self":
			c.EndsSelf = true
		case "keys":
			c.Keys = true
		case "final":
			c.Final = r.str()
			if c.Final != "delete" && c.Final != "move" {
				return GlogClear{}, false
			}
		}
	}
	if r.bad || r.i != len(r.f) {
		return GlogClear{}, false
	}
	if !bytes.Equal(EncodeGlogClearBody(c), b) {
		return GlogClear{}, false
	}
	return c, true
}

// decodeGlogClearWire is decodeClearWire: the body and the two signatures (nil
// when absent).
func decodeGlogClearWire(b []byte) (body, sigAdmin, sigOwner []byte, ok bool) {
	frames, fine := glogFrames(b)
	if !fine || len(frames) != 4 || string(frames[0]) != GlogClearWireLabel {
		return nil, nil, nil, false
	}
	body, sa, so := frames[1], frames[2], frames[3]
	if (len(sa) != 0 && len(sa) != ed25519SignatureBytes) || (len(so) != 0 && len(so) != ed25519SignatureBytes) {
		return nil, nil, nil, false
	}
	if len(sa) == 0 {
		sa = nil
	}
	if len(so) == 0 {
		so = nil
	}
	return body, sa, so, true
}

// --- an entry as a request carries it --------------------------------------------

// glogEntry is an entry decoded and held to its shape and its class.
type glogEntry struct {
	clear      GlogClear
	clearRaw   []byte // the stored clear column (the wire)
	body       []byte // the clear body inside it
	sigAdmin   []byte // nil: absent
	sigOwner   []byte // nil: absent
	sealed     []byte
	removal    []byte // nil: absent
	logID      string // hex
	prevHash   string // hex
	size       int
	entryHash  []byte
	appendMsg  []byte
	tokensNeed int
}

func (e *glogEntry) isRekey() bool    { return e.clear.Set != nil }
func (e *glogEntry) isRoot() bool     { return e.clear.Root != nil }
func (e *glogEntry) isKeychain() bool { return e.clear.Admin != nil || e.clear.Owner != nil }

// isOwnerChange: the clear changes the owner key (genesis included), what an
// ended log keeps (glogFinalEntriesSQL, migration 0242).
func (e *glogEntry) isOwnerChange() bool { return e.clear.Owner != nil }

// maxClass is the largest class the entry may use (glogWire.ts
// entrySizeAllowed: a set with `full`, 2 MiB; a set without, 512 KiB;
// anything else, 256 KiB).
func (e *glogEntry) maxClass() int {
	switch {
	case e.clear.Set != nil && e.clear.Full:
		return GlogRekeyMaxClass
	case e.clear.Set != nil:
		return GlogLightRekeyMaxClass
	}
	return GlogEntryMaxClass
}

// parseGlogEntry decodes the three halves of an entry from the wire. On a
// refusal it has answered — VALIDATION_FAILED (the JSON wire), GLOG_MALFORMED
// (a clear that does not parse, or a sealed_len that is not sealed's length),
// GLOG_TOO_LARGE with the largest class allowed — and ok is false. Free:
// nothing is read or spent before it.
func parseGlogEntry(clearB64, sealedB64, removalB64 string) (*glogEntry, bool) {
	clearRaw, ok := glogB64(clearB64, GlogClass2M)
	if !ok {
		AckReason("VALIDATION_FAILED", "clear", false, nil)
		return nil, false
	}
	sealed, ok := glogB64(sealedB64, GlogClass2M)
	if !ok {
		AckReason("VALIDATION_FAILED", "sealed", false, nil)
		return nil, false
	}
	var removal []byte
	if removalB64 != "" {
		if removal, ok = glogB64(removalB64, GlogClass2M); !ok {
			AckReason("VALIDATION_FAILED", "removal_sealed", false, nil)
			return nil, false
		}
	}
	body, sa, so, ok := decodeGlogClearWire(clearRaw)
	if !ok {
		AckReason(GlogMalformed, "clear_wire", false, nil)
		return nil, false
	}
	c, ok := decodeGlogClearBody(body)
	if !ok {
		AckReason(GlogMalformed, "clear_body", false, nil)
		return nil, false
	}
	if int(c.SealedLen) != len(sealed) {
		AckReason(GlogMalformed, "sealed_len", false, nil)
		return nil, false
	}
	e := &glogEntry{clear: c, clearRaw: clearRaw, body: body, sigAdmin: sa, sigOwner: so, sealed: sealed, removal: removal,
		logID: glogHex(c.LogID), prevHash: glogHex(c.PrevHash)}
	e.size = len(clearRaw) + len(sealed) + len(removal)
	if e.size > e.maxClass() || !GlogClassOf(e.size) {
		AckErrorWithDetails(GlogTooLarge, "the entry is not one of the classes its ops allow", false,
			map[string]interface{}{"class": e.maxClass()})
		return nil, false
	}
	e.entryHash = GlogEntryHash(c.LogID, c.Rev, c.PrevHash, clearRaw, sealed, removal)
	e.appendMsg = GlogAppendMsg(c.LogID, c.Rev, c.PrevHash, clearRaw, sealed, removal)
	e.tokensNeed = GlogWriteTokensFor(e.size)
	return e, true
}

// glogSign signs msg with the receipt key's seed.
func glogSign(seed, msg []byte) []byte {
	return ed25519.Sign(ed25519.NewKeyFromSeed(seed), msg)
}
