package oramahost

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
)

// THE GROUP LOG'S CREDENTIALS.
//
// THE TOKEN SEAM. A log call is paid with blind tokens of the log token family
// (serverless/introvoprf glog.go: RFC 9497 POPRF, the UTC day as the public
// info). oramahost may not build against the curve (scripts/serversql admits
// introvoprf as the one shared module that does), so the functions hand their
// primitives in: GlogPrimitives is the whole surface this code needs, in
// builtin types only, and introvoprf.GlogFamily satisfies it without
// importing anything of ours. Each function names it in ONE line (`glogCrypto`
// in its glogcrypto.go). log-issue, which ISSUES tokens, is a router function
// and builds against introvoprf directly, as intro-issue does.
//
// THE SECRETS, both set by the operator (from their vault, synced by
// secrets:sync), never by this code, each 32 bytes as 64 hex
// characters: GLOG_OPRF_SEED (the family's master seed) and GLOG_RECEIPT_KEY
// (the Ed25519 seed the receipts are signed with; `pnpm glog-receipt-key`
// pins its public half). A namespace without one answers
// NAMESPACE_MISCONFIGURED, retryable, before anything is spent.

// GlogPrimitives is the log VOPRF family and the set-key check, as the
// functions get them from introvoprf.
type GlogPrimitives interface {
	// RedeemGlogTokens judges the tokens one call pays with (label "write" or
	// "read"; each token the JSON bytes a request carries, as `[]byte`: the
	// interface names builtin types only, so a type of another package never
	// has to be the same type on both sides), in this order:
	// the key day (a day that is not the server's today is refusal
	// GLOG_KEY_DAY with currentDay, judged before anything else), no token
	// twice, each token genuine. It answers the tokens' spent hashes, in order,
	// or a refusal: "GLOG_KEY_DAY", "GLOG_BUDGET" (not genuine, or repeated),
	// "VALIDATION_FAILED" (a malformed token) or "GLOG_INTERNAL" (its own
	// failure: a seed or label it cannot use). It reads and writes nothing;
	// spending is the caller's.
	RedeemGlogTokens(seed []byte, label string, tokens [][]byte, nowMs int64) (spent []string, refusal string, currentDay int64)
	// CheckGlogSetKey: a set's token is a canonical, prime-order Ed25519 point.
	CheckGlogSetKey(key []byte) bool
}

// The labels RedeemGlogTokens is asked about.
const (
	GlogLabelWrite = "write"
	GlogLabelRead  = "read"
)

// The secrets' names (the GetSecret literals below are what secrets:sync and
// the deploy guard find; the tests set them through these constants).
const (
	GlogOprfSeedSecret   = "GLOG_OPRF_SEED"
	GlogReceiptKeySecret = "GLOG_RECEIPT_KEY"
)

// The reasons of a NAMESPACE_MISCONFIGURED log call.
const (
	ReasonGlogSeedMissing      = "glog_oprf_seed_missing"
	ReasonGlogSeedMalformed    = "glog_oprf_seed_malformed"
	ReasonGlogReceiptMissing   = "glog_receipt_key_missing"
	ReasonGlogReceiptMalformed = "glog_receipt_key_malformed"
	glogSecretHexChars         = 64
	glogReasonCredential       = "credential"
	glogReasonWriteTokens      = "write_tokens"
	glogReasonReadToken        = "read_token"
	glogReasonOwnerCall        = "owner_call"
	glogReasonEndsSelfNoToken  = "ends_self_without_token"
	glogReasonUnusedOwnerToken = "owner_call_with_tokens"
)

func glogSecretHex(raw, missing, malformed string) ([]byte, string) {
	if raw == "" {
		return nil, missing
	}
	if len(raw) != glogSecretHexChars {
		return nil, malformed
	}
	b, err := hex.DecodeString(raw)
	if err != nil {
		return nil, malformed
	}
	return b, ""
}

// GlogOprfSeed reads GLOG_OPRF_SEED for log-issue; on a refusal
// (NAMESPACE_MISCONFIGURED, retryable) it has answered.
func GlogOprfSeed() ([]byte, bool) { return glogOprfSeed() }

// glogOprfSeed reads GLOG_OPRF_SEED; on a refusal it has answered.
func glogOprfSeed() ([]byte, bool) {
	seed, reason := glogSecretHex(GetSecret("GLOG_OPRF_SEED"), ReasonGlogSeedMissing, ReasonGlogSeedMalformed)
	if reason != "" {
		AckReason("NAMESPACE_MISCONFIGURED", reason, true, nil)
		return nil, false
	}
	return seed, true
}

// glogReceiptSeed reads GLOG_RECEIPT_KEY; on a refusal it has answered.
func glogReceiptSeed() ([]byte, bool) {
	seed, reason := glogSecretHex(GetSecret("GLOG_RECEIPT_KEY"), ReasonGlogReceiptMissing, ReasonGlogReceiptMalformed)
	if reason != "" {
		AckReason("NAMESPACE_MISCONFIGURED", reason, true, nil)
		return nil, false
	}
	return seed, true
}

// glogMark is a random value naming one commit (commit_mark, replay.mark,
// index.mark): drawn from nothing, so it names nobody. false: the system's
// randomness failed, which no caller may paper over.
func glogMark() (string, bool) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", false
	}
	return hex.EncodeToString(b[:]), true
}

// glogMarkOrFail is glogMark that answers on failure. It runs before the
// commit, so nothing has landed: GLOG_INTERNAL, retryable.
func glogMarkOrFail(fn string) (string, bool) {
	m, ok := glogMark()
	if !ok {
		LogError(fn + ": step:mark randomness failed")
		glogAckInternal(GlogInternalRandomness, "the system's randomness failed", true)
	}
	return m, ok
}

// GlogAckInternal is glogAckInternal for log-issue.
func GlogAckInternal(reason, message string, retryable bool) {
	glogAckInternal(reason, message, retryable)
}

// glogAckInternal answers GLOG_INTERNAL {reason}: the function's own failure,
// where the code knows that what the call asked for did not land.
func glogAckInternal(reason, message string, retryable bool) {
	AckErrorWithDetails(GlogInternal, message, retryable, map[string]interface{}{"reason": reason})
}

// glogAckRaced answers a write whose commit lost its guard twice to races
// (nothing of it landed; a retry of the same bytes is judged afresh).
func glogAckRaced(fn, what string) {
	LogError(fn + ": step:commit lost twice")
	glogAckInternal(GlogInternalRaced, "the "+what+" raced and was not committed", true)
}

// glogRedeem verifies the tokens a call carries. On a refusal it has answered
// (nothing is spent: an invalid token is nothing to spend). ok=true with the
// spent hashes, in order.
func glogRedeem(p GlogPrimitives, fn, label string, tokens []json.RawMessage, nowMs int64) ([]string, bool) {
	seed, ok := glogOprfSeed()
	if !ok {
		return nil, false
	}
	raw := make([][]byte, len(tokens))
	for i, t := range tokens {
		raw[i] = t
	}
	hashes, refusal, current := p.RedeemGlogTokens(seed, label, raw, nowMs)
	switch refusal {
	case "":
		if len(hashes) != len(tokens) {
			LogError(fn + ": step:redeem answered a count that is not the tokens'")
			glogAckInternal(GlogInternalRedeem, "the tokens could not be judged", false)
			return nil, false
		}
		return hashes, true
	case GlogKeyDay:
		AckErrorWithDetails(GlogKeyDay, "the tokens are not of the server's day", false,
			map[string]interface{}{"current": current})
	case GlogBudget:
		AckErrorWithDetails(GlogBudget, "too few, unknown, expired or spent tokens", false,
			map[string]interface{}{"reason": GlogBudgetTokens})
	case "VALIDATION_FAILED":
		AckReason("VALIDATION_FAILED", label+"_token", false, nil)
	default:
		// GLOG_INTERNAL from the family, or anything it may not answer.
		LogError(fn + ": step:redeem")
		glogAckInternal(GlogInternalRedeem, "the tokens could not be judged", false)
	}
	return nil, false
}

// glogAckBudget answers GLOG_BUDGET for one budget.
func glogAckBudget(reason string) {
	AckErrorWithDetails(GlogBudget, "the budget is exhausted", false, map[string]interface{}{"reason": reason})
}

// --- the owner-key call -------------------------------------------------

// GlogOwnerCall is an owner-key call's credential on the wire.
type GlogOwnerCall struct {
	Minute  *int64 `json:"minute"`
	Counter *int64 `json:"counter"`
	Sig     string `json:"sig"`
}

// glogSignedMinute is a signed minute and counter, decoded (owner and index
// calls share them).
type glogSignedMinute struct {
	minute, counter int64
	sig             []byte
}

func parseGlogOwnerCall(oc *GlogOwnerCall) (glogSignedMinute, bool) {
	if oc == nil || oc.Minute == nil || oc.Counter == nil || *oc.Counter < 0 || *oc.Minute < 0 {
		return glogSignedMinute{}, false
	}
	sig, ok := glogSig(oc.Sig)
	if !ok {
		return glogSignedMinute{}, false
	}
	return glogSignedMinute{minute: *oc.Minute, counter: *oc.Counter, sig: sig}, true
}

// glogClockHolds answers GLOG_CLOCK {server_minute} when the minute is more
// than a minute from the server's. Free (nothing read).
func glogClockHolds(minute, nowMs int64) bool {
	now := nowMs / 60000
	if minute < now-GlogClockSkewMin || minute > now+GlogClockSkewMin {
		AckErrorWithDetails(GlogClock, "the call's minute is not the server's", false,
			map[string]interface{}{"server_minute": now})
		return false
	}
	return true
}

// glogSigHash is the replay table's key of a verified signature.
func glogSigHash(sig []byte) string { return glogHex(glogH(sig)) }

// THE OWNER KEY'S BYTES. An owner-key append pays no
// write token (the repair of a pending phone with the words), and its
// only bound was the call budget, 60 a minute and 2,000 a day per log — with
// entries up to the 2 MiB class, about 4 GiB a day into one log, which every
// member downloads, and a log costs one write token to create. So the entries
// an owner-key append LANDS are bounded by their stored size too, per log per
// UTC day: GlogOwnerBytesPerDay, the daily write budget of one device
// (8 MiB: four full checkpoints, or a root
// entry's restate with room to spare). Over it GLOG_BUDGET `owner_bytes`,
// judged when the call is taken (before it is counted) from the log's
// `owner_bytes_day` counter (migration 0257), which the landing's commit moves
// by the entry's size. Appends to one log land one at a time (each names the
// tail it extends), so the read-then-commit bound is exact. An owner-key READ
// is not bounded here: it stores nothing.
//
// Not changed, for the owner: a create still costs the genesis's write tokens
// (one, for a 4 KiB genesis); the request's token count is the client's, so
// pricing a create higher is a change of the wire.
const (
	GlogOwnerBytesPerDay = 8 << 20
	GlogBudgetOwnerBytes = "owner_bytes"
)

// glogOwnerAppendCountsSQL is glogOwnerCountsSQL with the day's owner-key
// bytes beside the calls: what an owner-key APPEND is judged on. Args: log_id,
// minute, day, day.
const glogOwnerAppendCountsSQL = `SELECT kind, n FROM group_log_counters
 WHERE log_id = ? AND ((kind = 'owner_min' AND period = ?) OR (kind = 'owner_day' AND period = ?)
                       OR (kind = 'owner_bytes_day' AND period = ?))`

// glogOwnerState is what an owner-key call is judged on beside the log row.
type glogOwnerState struct {
	Replayed   bool
	MinCount   int64
	DayCount   int64
	BytesToday int64 // owner-key bytes landed today: read for an append only
}

// glogOwnerCallRows reads, for one verified signature, whether it was taken
// and the log's owner-call counts this minute and today.
func glogOwnerCallRows(logID string, sigHash string, minute, day int64, forAppend bool) (glogOwnerState, error) {
	var replay []struct {
		Taken int64 `json:"taken"`
	}
	var counts []struct {
		Kind string `json:"kind"`
		N    int64  `json:"n"`
	}
	counted := Query(glogOwnerCountsSQL, logID, minute, day)
	if forAppend {
		counted = Query(glogOwnerAppendCountsSQL, logID, minute, day, day)
	}
	err := DBQueryBatchInto([]DBOp{
		Query(glogReplayReadSQL, sigHash),
		counted,
	}, []interface{}{&replay, &counts})
	if err != nil {
		return glogOwnerState{}, err
	}
	st := glogOwnerState{Replayed: len(replay) > 0}
	for _, c := range counts {
		switch c.Kind {
		case "owner_min":
			st.MinCount = c.N
		case "owner_day":
			st.DayCount = c.N
		case "owner_bytes_day":
			st.BytesToday = c.N
		}
	}
	return st, nil
}

// glogTakeOwnerCall verifies an owner-key call against the log's owner key and
// takes it: GLOG_BAD_OWNER (the signature, nothing counted), GLOG_REPLAY (the
// same signature again, charging nothing), GLOG_BUDGET owner_calls (over 60 a
// minute or 2,000 a day). A call it takes is counted, in one commit with its
// replay row, and the day's last_seen moved. On a refusal it has answered.
func glogTakeOwnerCall(fn, function, logIDHex string, log *glogLogRow, requestHash []byte, oc glogSignedMinute, nowMs int64) bool {
	return glogTakeOwnerCallSized(fn, function, logIDHex, log, requestHash, oc, nowMs, 0)
}

// glogTakeOwnerCallSized is glogTakeOwnerCall for an owner-key APPEND of an
// entry of `size` stored bytes (> 0): beside the call budget, the day's
// owner-key bytes must leave room for it (GLOG_BUDGET `owner_bytes`, nothing
// counted). size 0 is any other owner-key call.
func glogTakeOwnerCallSized(fn, function, logIDHex string, log *glogLogRow, requestHash []byte, oc glogSignedMinute, nowMs int64, size int) bool {
	logID, _ := GlogHex32(logIDHex)
	if !glogVerify(log.OwnerPub, GlogOwnerCallMsg(function, logID, requestHash, oc.minute, oc.counter), oc.sig) {
		AckError(GlogBadOwner, "the owner key did not sign this call", false)
		return false
	}
	sigHash := glogSigHash(oc.sig)
	nowMin, day := nowMs/60000, GlogDayOf(nowMs)
	st, err := glogOwnerCallRows(logIDHex, sigHash, nowMin, day, size > 0)
	if err != nil {
		AckDBError(fn+": step:owner_call_read", err)
		return false
	}
	if st.Replayed {
		AckError(GlogReplay, "this signed call was already taken", true)
		return false
	}
	if st.MinCount >= GlogOwnerCallsPerMinute || st.DayCount >= GlogOwnerCallsPerDay {
		glogAckBudget(GlogBudgetOwnerCalls)
		return false
	}
	// MUTATION: the bytes unread — an owner key lands 2 MiB entries 2,000
	// times a day into one log.
	if size > 0 && st.BytesToday+int64(size) > GlogOwnerBytesPerDay {
		glogAckBudget(GlogBudgetOwnerBytes)
		return false
	}
	mark, ok := glogMarkOrFail(fn)
	if !ok {
		return false
	}
	res, err := DBTransaction([]DBOp{
		Exec(glogReplayTakeSQL, sigHash, nowMin, mark,
			logIDHex, nowMin, GlogOwnerCallsPerMinute, logIDHex, day, GlogOwnerCallsPerDay),
		Exec(glogCounterIfMarkSQL, logIDHex, "owner_min", nowMin, sigHash, mark),
		Exec(glogCounterIfMarkSQL, logIDHex, "owner_day", day, sigHash, mark),
		Exec(glogReplayPruneSQL, nowMin-GlogReplayKeepMin, glogReplayPruneBatch),
		Exec(glogLastSeenSQL, day, logIDHex, day),
	})
	if err != nil {
		AckDBError(fn+": step:owner_call_take", err)
		return false
	}
	if res.At(0).RowsAffected == 1 {
		return true
	}
	// Raced: taken meanwhile, or the budget filled meanwhile.
	again, err := glogOwnerCallRows(logIDHex, sigHash, nowMin, day, false)
	if err != nil {
		AckDBError(fn+": step:owner_call_reread", err)
		return false
	}
	if again.Replayed {
		AckError(GlogReplay, "this signed call was already taken", true)
		return false
	}
	glogAckBudget(GlogBudgetOwnerCalls)
	return false
}
