package introvoprf

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"

	"filippo.io/edwards25519"
)

// THE GROUP-LOG TOKENS.
//
// The private group log (group-log-*) is reached with no session: a write pays
// with WRITE tokens, a read with READ tokens, both POPRF outputs issued blind
// through the router, so a log call cannot be linked to the account that was
// issued the tokens. The construction is this package's (RFC 9497 POPRF,
// ristretto255-SHA512, poprf.go; the Rust core's voprf.rs on the device); what
// differs from the intro family is the calendar:
//
//   - one ROOT key per label, DeriveKeyPair(GLOG_OPRF_SEED,
//     "anchat-glog-write-root-v1") and "anchat-glog-read-root-v1", and the UTC
//     DAY (days since the Unix epoch) is the POPRF info: "anchat-glog-write-v1:"
//     ‖ decimal(day) and "anchat-glog-read-v1:" ‖ decimal(day);
//   - the hidden input is label ‖ nonce, with NO day inside: the day is bound by
//     the info that evaluates it, and the redemption names its key day in clear;
//   - issuance evaluates under today's or tomorrow's key (tomorrow's so a device
//     holds tokens at the day's turn), redemption verifies under TODAY's key only,
//     so a token cannot be stockpiled and a day's budget is one day's;
//   - a key day outside that is GLOG_KEY_DAY carrying the server's current day,
//     judged before any spent check and charging nothing (*GlogKeyDayError).
//
// It lives in this module beside the intro family, not in a module of its own:
// the server SQL lint (scripts/serversql) admits exactly one shared module
// besides oramahost that builds against the curve, with its pinned go.sum, and
// a second one would be a change to that lint's reviewed branch. Nothing of the
// intro family's API or behaviour changes.
//
// The tables are migration 0222's: `group_log_spent` (one row per redeemed
// token) and `group_log_issued` (the count per account, device, key day and
// label). The SPENT rows are written by the redeeming functions' own commits
// (serverless/oramahost glogsql.go: every token of a call in one statement,
// under the commit's mark, so a lost commit spends nothing) and pruned by
// group-log-prune; this package only computes their key (GlogSpentHash). The
// ISSUED statements below are log-issue's, handed to the host from its
// function.go, so pnpm db:lint:server checks them there.
//
// GlogFamily is the redemption side as the redeeming functions take it
// (oramahost.GlogPrimitives): builtin types only, so the functions
// name it in one line and oramahost never builds against the curve.

// Protocol labels: changing one is a new token, root or info version, never an
// edit.
const (
	GlogWriteTokenLabel = "anchat-glog-write-v1"
	GlogReadTokenLabel  = "anchat-glog-read-v1"
	GlogWriteRootLabel  = "anchat-glog-write-root-v1"
	GlogReadRootLabel   = "anchat-glog-read-root-v1"
	GlogWriteInfoPrefix = "anchat-glog-write-v1:"
	GlogReadInfoPrefix  = "anchat-glog-read-v1:"
)

// The fixed daily amounts per (account, device, key day), whether or not they
// are used, so the count says nothing of activity. Both are
// whole numbers of batches of MaxBatch.
const (
	GlogWriteTokensPerDay = 512
	GlogReadTokensPerDay  = 2048
)

// GlogBatch is one issuance: introvoprf.MaxBatch blinded elements.
const GlogBatch = MaxBatch

// GlogRefusalKeyDay is the refusal code of a key day the server does not take
// for the call (issue: not today or tomorrow; redeem: not today). Its details
// carry `current`, the server's UTC day.
const GlogRefusalKeyDay = "GLOG_KEY_DAY"

// The bounds of a key day: 2024-01-01 .. 9999-12-31 UTC, so a value in seconds
// or milliseconds is never read as a day (the intro epochs bound their years
// the same way).
const (
	GlogMinDay = 19723
	GlogMaxDay = 2932896
)

const glogDayMs = 86400000

// GlogLabel names which of the two token families a call pays with.
type GlogLabel uint8

const (
	GlogWrite GlogLabel = 1
	GlogRead  GlogLabel = 2
)

var (
	// ErrInvalidGlogLabel: neither GlogWrite nor GlogRead.
	ErrInvalidGlogLabel = errors.New("introvoprf: the glog label must be write or read")
	// ErrInvalidGlogDay: a key day outside GlogMinDay..GlogMaxDay (a malformed
	// request, apart from a well-formed day the server does not take now, which is
	// *GlogKeyDayError).
	ErrInvalidGlogDay = errors.New("introvoprf: the glog key day is not a UTC day number")
	// ErrGlogTokenInvalid: the token's y is not the server's evaluation of its
	// input under its key day's key (GLOG_BUDGET to the caller).
	ErrGlogTokenInvalid = errors.New("introvoprf: the glog token is not valid")
	// ErrGlogTokenRepeated: one request carries the same token twice. Without
	// this refusal the unspent guard (each hash absent) passes and the spend
	// writes one row for two tokens charged (GLOG_BUDGET to the caller).
	ErrGlogTokenRepeated = errors.New("introvoprf: the same glog token twice in one request")
)

// GlogKeyDayError is GLOG_KEY_DAY: a well-formed key day the server does not
// take for this call now. Current is the server's UTC day, which the device
// re-selects from at once. Callers test for it with a type assertion
// (`err.(*GlogKeyDayError)`), never errors.As (TinyGo's reflect).
type GlogKeyDayError struct {
	Current int64
}

func (e *GlogKeyDayError) Error() string {
	return "introvoprf: GLOG_KEY_DAY, the server's day is " + strconv.FormatInt(e.Current, 10)
}

// Valid reports whether l is one of the two labels.
func (l GlogLabel) Valid() bool { return l == GlogWrite || l == GlogRead }

// Name is the label as the issued table and the wire spell it: "write" | "read".
func (l GlogLabel) Name() string {
	switch l {
	case GlogWrite:
		return "write"
	case GlogRead:
		return "read"
	}
	return ""
}

// ParseGlogLabel reads Name's spelling back.
func ParseGlogLabel(s string) (GlogLabel, bool) {
	switch s {
	case "write":
		return GlogWrite, true
	case "read":
		return GlogRead, true
	}
	return 0, false
}

// TokenLabel is the label at the head of the token input.
func (l GlogLabel) TokenLabel() string {
	if l == GlogRead {
		return GlogReadTokenLabel
	}
	return GlogWriteTokenLabel
}

// TokensPerDay is the fixed amount a device is issued under one key day.
func (l GlogLabel) TokensPerDay() int {
	if l == GlogRead {
		return GlogReadTokensPerDay
	}
	return GlogWriteTokensPerDay
}

func (l GlogLabel) infoPrefix() string {
	if l == GlogRead {
		return GlogReadInfoPrefix
	}
	return GlogWriteInfoPrefix
}

func (l GlogLabel) rootLabel() string {
	if l == GlogRead {
		return GlogReadRootLabel
	}
	return GlogWriteRootLabel
}

// ValidGlogDay reports whether day is within GlogMinDay..GlogMaxDay.
func ValidGlogDay(day int64) bool { return day >= GlogMinDay && day <= GlogMaxDay }

// GlogDay is the UTC day of a unix time in ms: floor(ms / 86 400 000).
func GlogDay(ms int64) int64 {
	d := ms / glogDayMs
	if ms%glogDayMs < 0 {
		d--
	}
	return d
}

// GlogInfo is the POPRF info of a label's day: prefix ‖ decimal(day). The day
// is the caller's to have judged (ValidGlogDay).
func GlogInfo(l GlogLabel, day int64) []byte {
	return []byte(l.infoPrefix() + strconv.FormatInt(day, 10))
}

// DeriveGlogRoot is DeriveKeyPair(seed, the label's root label) in POPRF mode:
// a label's one root key. The seed is refused first, then the label.
func DeriveGlogRoot(seed []byte, l GlogLabel) (RootKey, error) {
	if len(seed) != SeedBytes {
		return RootKey{}, ErrInvalidSeed
	}
	if !l.Valid() {
		return RootKey{}, ErrInvalidGlogLabel
	}
	return DeriveRootKey(seed, l.rootLabel())
}

// GlogTokenInput is x = label ‖ nonce (no day: the key day's info binds it).
// TokenInput's contract on the nonce: the caller refused a wrong length as the
// request's shape, so a wrong one here is a defect and panics.
func GlogTokenInput(l GlogLabel, nonce []byte) []byte {
	if !l.Valid() {
		panic("introvoprf.GlogTokenInput: not a glog label; the request's shape check was skipped")
	}
	if len(nonce) != NonceBytes {
		panic("introvoprf.GlogTokenInput: the nonce must be 32 bytes; the request's shape check was skipped")
	}
	label := l.TokenLabel()
	x := make([]byte, 0, len(label)+NonceBytes)
	x = append(x, label...)
	return append(x, nonce...)
}

// GlogSpentHash is a token's spent key: hex(SHA-256(u32be(key_day) ‖ x)). The
// key day is in it because x is not: the same nonce under two days' infos is two
// tokens, and the table holds nothing that redeems. The device computes the same
// value for its wallet (glogToken.ts).
func GlogSpentHash(keyDay int64, input []byte) string {
	if !ValidGlogDay(keyDay) {
		panic("introvoprf.GlogSpentHash: not a glog key day; the day check was skipped")
	}
	b := make([]byte, 0, 4+len(input))
	b = binary.BigEndian.AppendUint32(b, uint32(keyDay))
	b = append(b, input...)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// JudgeGlogIssueDay: issuance takes today's or tomorrow's key day. Anything
// else well formed is *GlogKeyDayError; a malformed day ErrInvalidGlogDay.
func JudgeGlogIssueDay(keyDay, nowMs int64) error {
	if !ValidGlogDay(keyDay) {
		return ErrInvalidGlogDay
	}
	today := GlogDay(nowMs)
	if keyDay != today && keyDay != today+1 {
		return &GlogKeyDayError{Current: today}
	}
	return nil
}

// JudgeGlogRedeemDay: redemption takes today's key day only (a token of
// tomorrow is not redeemable today, one of yesterday no longer).
func JudgeGlogRedeemDay(keyDay, nowMs int64) error {
	if !ValidGlogDay(keyDay) {
		return ErrInvalidGlogDay
	}
	if today := GlogDay(nowMs); keyDay != today {
		return &GlogKeyDayError{Current: today}
	}
	return nil
}

// IssueGlogBatch is the issuing function's POPRF step: the key day judged
// first (GLOG_KEY_DAY before anything is derived or counted), then the label's
// root derived and the batch evaluated under the day's info with its DLEQ proof.
// The count asked (GlogBatchExpected) and the commit of the issued count are
// the caller's. The root's key id is returned for the answer to name
// (`key_id`): the client refuses an answer under a root it does not pin.
func IssueGlogBatch(seed []byte, l GlogLabel, keyDay, nowMs int64, blinded [][]byte) (evaluated [][]byte, proof []byte, keyID string, err error) {
	if err = JudgeGlogIssueDay(keyDay, nowMs); err != nil {
		return nil, nil, "", err
	}
	k, err := DeriveGlogRoot(seed, l)
	if err != nil {
		return nil, nil, "", err
	}
	evaluated, proof, err = k.BlindEvaluateBatch(blinded, GlogInfo(l, keyDay))
	if err != nil {
		return nil, nil, "", err
	}
	return evaluated, proof, k.KeyID, nil
}

// GlogBatchExpected is how many tokens a device may be issued now under a key
// day of a label, having been issued `issued`: a full batch while the day's
// fixed amount allows, 0 when it is reached.
func GlogBatchExpected(l GlogLabel, issued int) int {
	left := l.TokensPerDay() - issued
	if left <= 0 {
		return 0
	}
	if left > GlogBatch {
		return GlogBatch
	}
	return left
}

// GlogTokenWire is a token as a request carries it: its key day in clear, the
// nonce and y in standard base64.
type GlogTokenWire struct {
	D int64  `json:"d"`
	T string `json:"t"`
	Y string `json:"y"`
}

// GlogToken is a well-formed token.
type GlogToken struct {
	KeyDay int64
	Nonce  []byte
	Y      []byte
}

// ParseGlogToken: the day within bounds, t 32 bytes and y 64 bytes in
// standard base64, one spelling. Anything else is a malformed request
// (VALIDATION_FAILED); whether a well-formed token is redeemable is
// VerifyGlogTokens'.
func ParseGlogToken(w GlogTokenWire) (GlogToken, bool) {
	if !ValidGlogDay(w.D) {
		return GlogToken{}, false
	}
	t, ok := glogBase64Exact(w.T, NonceBytes)
	if !ok {
		return GlogToken{}, false
	}
	y, ok := glogBase64Exact(w.Y, OutputBytes)
	if !ok {
		return GlogToken{}, false
	}
	return GlogToken{KeyDay: w.D, Nonce: t, Y: y}, true
}

// glogBase64Exact decodes standard base64 of exactly n bytes in its one
// spelling: the decoder skips CR and LF even when strict, so the text is also
// held to the re-encoding of what it decoded to.
func glogBase64Exact(s string, n int) ([]byte, bool) {
	b, err := base64.StdEncoding.Strict().DecodeString(s)
	if err != nil || len(b) != n || base64.StdEncoding.EncodeToString(b) != s {
		return nil, false
	}
	return b, true
}

// VerifyGlogTokens is a redeeming function's VOPRF step, for the tokens one
// call pays with, in the order the design fixes:
//
//  1. every token's key day is today, else *GlogKeyDayError (the first that is
//     not), before any key is derived or any spend read: it charges nothing;
//  2. no token twice in the request (ErrGlogTokenRepeated);
//  3. each y is the server's evaluation of its input under the label's root and
//     today's info, in constant time (ErrGlogTokenInvalid).
//
// It answers the spent hashes, in order: the caller reads them, refuses a spent
// one (GLOG_BUDGET), and writes them in the commit that lands the call.
func VerifyGlogTokens(seed []byte, l GlogLabel, tokens []GlogToken, nowMs int64) ([]string, error) {
	if !l.Valid() {
		return nil, ErrInvalidGlogLabel
	}
	if len(tokens) == 0 {
		return nil, ErrInvalidInput
	}
	for _, t := range tokens {
		if err := JudgeGlogRedeemDay(t.KeyDay, nowMs); err != nil {
			return nil, err
		}
		if len(t.Nonce) != NonceBytes {
			return nil, ErrInvalidInput
		}
	}
	today := GlogDay(nowMs)
	hashes := make([]string, len(tokens))
	seen := make(map[string]bool, len(tokens))
	for i, t := range tokens {
		hashes[i] = GlogSpentHash(today, GlogTokenInput(l, t.Nonce))
		if seen[hashes[i]] {
			return nil, ErrGlogTokenRepeated
		}
		seen[hashes[i]] = true
	}
	k, err := DeriveGlogRoot(seed, l)
	if err != nil {
		return nil, err
	}
	info := GlogInfo(l, today)
	for _, t := range tokens {
		ok, err := k.VerifyToken(GlogTokenInput(l, t.Nonce), info, t.Y)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, ErrGlogTokenInvalid
		}
	}
	return hashes, nil
}

// --- the family as the redeeming functions take it ---------------------------

// The refusals GlogFamily answers, spelt as the functions answer them (this
// package imports nothing of oramahost; oramahost's glogRedeem reads these).
const (
	GlogRefusalBudget     = "GLOG_BUDGET"
	GlogRefusalValidation = "VALIDATION_FAILED"
	// GlogRefusalInternal: the family could not judge the tokens for a reason
	// of its own (a seed or a label it cannot use) — never the caller's.
	GlogRefusalInternal = "GLOG_INTERNAL"
)

// GlogFamily is the group-log token family as oramahost.GlogPrimitives asks
// for it, in builtin types only (the server SQL lint types this package's
// imports apart from the functions', so a standard-library type in the
// signature would not be the interface's). Every token-paid group-log function
// names it in ONE line (`glogCrypto` in its glogcrypto.go).
type GlogFamily struct{}

// RedeemGlogTokens judges the tokens one call pays with (label "write" or
// "read"; each token the JSON bytes a request carries, GlogTokenWire), in the order
// VerifyGlogTokens fixes. It answers the spent hashes, in order, or a refusal
// with the server's current day: GLOG_KEY_DAY (a key day that is not today),
// GLOG_BUDGET (not genuine, or the same token twice), VALIDATION_FAILED (a token
// that does not parse), GLOG_INTERNAL (an unknown label, no token, a seed it
// cannot use).
func (GlogFamily) RedeemGlogTokens(seed []byte, label string, raw [][]byte, nowMs int64) ([]string, string, int64) {
	l, ok := ParseGlogLabel(label)
	if !ok || len(raw) == 0 {
		return nil, GlogRefusalInternal, 0
	}
	tokens := make([]GlogToken, len(raw))
	for i, r := range raw {
		var w GlogTokenWire
		if json.Unmarshal(r, &w) != nil {
			return nil, GlogRefusalValidation, 0
		}
		t, ok := ParseGlogToken(w)
		if !ok {
			return nil, GlogRefusalValidation, 0
		}
		tokens[i] = t
	}
	hashes, err := VerifyGlogTokens(seed, l, tokens, nowMs)
	if kd, isKeyDay := err.(*GlogKeyDayError); isKeyDay {
		return nil, GlogRefusalKeyDay, kd.Current
	}
	switch err {
	case nil:
		return hashes, "", 0
	case ErrGlogTokenInvalid, ErrGlogTokenRepeated:
		return nil, GlogRefusalBudget, 0
	}
	return nil, GlogRefusalInternal, 0
}

// CheckGlogSetKey is the package's CheckGlogSetKey as a yes or no.
func (GlogFamily) CheckGlogSetKey(key []byte) bool { return CheckGlogSetKey(key) == nil }

// --- the issued counts --------------------------------------------------------
//
// group_log_issued(user_id TEXT, device_id TEXT, key_day INTEGER, label TEXT
// CHECK (label IN ('write','read')), tokens INTEGER, PRIMARY KEY (user_id,
// device_id, key_day, label)): how many tokens of a label a device was issued
// under a key day, never the tokens (as intro_issued counts). log-issue reads
// the count, judges the batch on it (GlogBatchExpected) and adds the batch in a
// client write whose guard holds the count it read. Pruned by group-log-prune
// once the key day is past.

const (
	// GlogIssuedReadSQL: what this device took of a label under a key day.
	// Args: user_id, device_id, key_day, label name.
	GlogIssuedReadSQL = `SELECT COALESCE(SUM(tokens), 0) AS tokens FROM group_log_issued
	 WHERE user_id = ? AND device_id = ? AND key_day = ? AND label = ?`
	// GlogIssuedAddHead + the write's applied guard + GlogIssuedAddTail adds a
	// batch to the count, only where the write's guard held. Args: user_id,
	// device_id, key_day, label name, tokens, then the guard's.
	GlogIssuedAddHead = `INSERT INTO group_log_issued (user_id, device_id, key_day, label, tokens) SELECT ?, ?, ?, ?, ? WHERE `
	GlogIssuedAddTail = `
	 ON CONFLICT(user_id, device_id, key_day, label) DO UPDATE SET tokens = tokens + excluded.tokens`
	// GlogIssuedGuardSQL: the count the batch was judged on still stands.
	// Args: user_id, device_id, key_day, label name, the count read.
	GlogIssuedGuardSQL = `COALESCE((SELECT SUM(tokens) FROM group_log_issued
	 WHERE user_id = ? AND device_id = ? AND key_day = ? AND label = ?), 0) = ?`
)

// --- token public keys in a set -----------------------------------------------

// ErrGlogBadSetKey: a token public key that is not the canonical encoding of an
// Ed25519 point of prime order ℓ (GLOG_BAD_SET to the caller).
var ErrGlogBadSetKey = errors.New("introvoprf: a set key is not a canonical prime-order Ed25519 point")

// glogMinusOne is −1 mod ℓ, i.e. ℓ − 1. Computed per call rather than as a
// package variable, so no initializer runs in the functions that import this
// package and never check a set.
func glogMinusOne() *edwards25519.Scalar {
	one := make([]byte, 32)
	one[0] = 1
	s, err := edwards25519.NewScalar().SetCanonicalBytes(one)
	if err != nil {
		panic("introvoprf: 1 is not a canonical scalar")
	}
	return edwards25519.NewScalar().Negate(s)
}

// CheckGlogSetKey refuses a token public key (a `set.tokens` entry) unless it
// is 32 bytes, decodes, is its own canonical encoding (edwards25519 accepts the
// non-canonical y ≥ p and the "negative zero" x; re-encoding tells them), is
// not of small order ([8]P ≠ O: the identity and the seven other torsion
// points), and lies in the prime-order subgroup ([ℓ]P = O, computed as
// [ℓ−1]P = −P: a point with a torsion component fails it). A low-order or mixed
// key could be "signed for" by anyone who holds the log id.
func CheckGlogSetKey(b []byte) error {
	if len(b) != 32 {
		return ErrGlogBadSetKey
	}
	p, err := edwards25519.NewIdentityPoint().SetBytes(b)
	if err != nil {
		return ErrGlogBadSetKey
	}
	if subtle.ConstantTimeCompare(p.Bytes(), b) != 1 {
		return ErrGlogBadSetKey
	}
	identity := edwards25519.NewIdentityPoint()
	if edwards25519.NewIdentityPoint().MultByCofactor(p).Equal(identity) == 1 {
		return ErrGlogBadSetKey
	}
	lMinusOneP := edwards25519.NewIdentityPoint().VarTimeDoubleScalarBaseMult(glogMinusOne(), p, edwards25519.NewScalar())
	if lMinusOneP.Equal(edwards25519.NewIdentityPoint().Negate(p)) != 1 {
		return ErrGlogBadSetKey
	}
	return nil
}
