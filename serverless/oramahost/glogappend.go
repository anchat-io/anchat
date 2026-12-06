package oramahost

import (
	"bytes"
	"encoding/json"
)

// group-log-create and group-log-append (the wire is glogWire.ts).
//
// THE ORDER, and what each step costs the caller:
//  1. the request's shape, its clear half (canonical frames, GLOG_MALFORMED)
//     and its class (GLOG_TOO_LARGE); the keys the clear's ops need carry their
//     signatures (GLOG_BAD_ADMIN / GLOG_BAD_OWNER); free;
//  2. the receipt key — NAMESPACE_MISCONFIGURED; free;
//  3. an owner-key call's minute — GLOG_CLOCK; free;
//  4. the VOPRF tokens, when the call carries any — GLOG_KEY_DAY, GLOG_BUDGET;
//     free (an invalid token is nothing to spend);
//  5. the log as it stands: unknown, gone, a duplicate (the same entry hash at
//     its rev: answered the receipt it has, spending nothing more), the token's
//     signature and membership, the signatures inside clear, the clear ops'
//     generations, the set, the CAS, the day's bounds (20 landed root entries;
//     4 landed full checkpoints, the owner key's apart), the tokens. A
//     refusal here spends ONE token of the call's, or, for an
//     admin-key rekey under the day's 64, counts against them.
// An owner-key call takes its signed minute (replay, 60/min, 2,000/day, and the
// day's owner-key bytes: GlogOwnerBytesPerDay) right
// after the log is read, before anything else is judged.

// glogCredential is what signed an append, beside the signatures in clear.
type glogCredential struct {
	tokenPub   []byte // the write token of the set (token path)
	tokenHex   string
	sigToken   []byte
	ownerCall  *glogSignedMinute
	tokens     []json.RawMessage
	adminValid bool // set by the judgement: clear's sig_admin verified under the log's admin key
}

// glogAppendState is what an append is judged on.
type glogAppendState struct {
	Log        *glogLogRow
	AtRev      *glogEntryAt
	TokenInSet bool
	AdminToday int64
	RootToday  int64
	FullToday  int64
	Spent      map[string]bool
}

// glogVerdict is the judgement: a refusal with what it charges, a duplicate,
// or the landing.
type glogVerdict struct {
	code      string
	message   string
	details   map[string]interface{}
	retryable bool
	dedupe    *glogEntryAt
	chargeOne bool // spend the first token (a refusal after the token check)
	countAdm  bool // count an admin-key rekey (a refusal, or the landing)
	adminPaid bool // the landing is paid by the admin key's daily bound
	countFull bool // the landing is a full checkpoint the day's 4 count (not the owner key's)
	spend     []string
}

func (v glogVerdict) refused() bool { return v.code != "" }

// glogKeyNeeds refuses, before anything is read, an entry whose clear ops need
// a key its clear carries no signature of (glogWire.ts clearAuthorityNeeded;
// free: it is the entry's shape).
func glogKeyNeeds(e *glogEntry) (string, bool) {
	c := e.clear
	admin, owner := e.sigAdmin != nil, e.sigOwner != nil
	switch {
	case (c.Owner != nil || c.Root != nil || c.Restate || c.Final != "") && !owner:
		return GlogBadOwner, false
	case (c.Set != nil || c.Admin != nil) && !admin && !owner:
		return GlogBadAdmin, false
	}
	return "", true
}

// judgeGlogAppend is the judgement of an append against the log as read (pure:
// tests drive it directly). hashes are the call's verified token hashes.
func judgeGlogAppend(p GlogPrimitives, e *glogEntry, cred *glogCredential, st glogAppendState, hashes []string, day int64) glogVerdict {
	charge := len(hashes) > 0
	refuse := func(code, msg string, details map[string]interface{}) glogVerdict {
		return glogVerdict{code: code, message: msg, details: details, chargeOne: charge}
	}
	if st.Log == nil {
		return refuse(GlogUnknown, "no such log", nil)
	}
	log := st.Log
	if log.State != "live" {
		return refuse(GlogGone, "the log has ended", map[string]interface{}{"state": log.State})
	}
	if st.AtRev != nil && st.AtRev.EntryHash == glogHex(e.entryHash) {
		return glogVerdict{dedupe: st.AtRev}
	}
	if cred.ownerCall == nil {
		if !VerifyEd25519Strict(cred.sigToken, e.appendMsg, cred.tokenPub) {
			return refuse(GlogBadSignature, "the token did not sign this entry", nil)
		}
		if !st.TokenInSet {
			return refuse(GlogNotInSet, "the token is not in the current set", nil)
		}
	}
	if e.sigAdmin != nil {
		if !glogVerify(log.AdminPub, GlogAdminSigMsg(e.body), e.sigAdmin) {
			return refuse(GlogBadAdmin, "the admin key did not sign this entry", nil)
		}
		cred.adminValid = true
	}
	ownerValid := false
	if e.sigOwner != nil {
		if !glogVerify(log.OwnerPub, GlogOwnerSigMsg(e.body), e.sigOwner) {
			return refuse(GlogBadOwner, "the owner key did not sign this entry", nil)
		}
		ownerValid = true
	}
	// An admin-key rekey (a set the admin key signed, appended with a token) is
	// paid by the log's 64 a day while they last; from here on a
	// refusal of one counts against them instead of spending a token.
	adminRekey := e.clear.Set != nil && cred.adminValid && cred.ownerCall == nil
	underAdminCap := adminRekey && st.AdminToday < GlogAdminRekeysPerDay
	if underAdminCap {
		refuse = func(code, msg string, details map[string]interface{}) glogVerdict {
			return glogVerdict{code: code, message: msg, details: details, countAdm: true}
		}
	}
	c := e.clear
	if a := c.Admin; a != nil && a.AdminGen != log.AdminGen+1 {
		return refuse(GlogBadAdmin, "the admin key's generation does not follow the log's", nil)
	}
	if o := c.Owner; o != nil && o.OwnerGen != log.OwnerGen+1 {
		return refuse(GlogBadOwner, "the owner key's generation does not follow the log's", nil)
	}
	if a := c.Admin; a != nil && !GlogValidPublicKey(a.AdminPubNext) {
		return refuse(GlogBadAdmin, "the next admin key is not a valid key", nil)
	}
	if o := c.Owner; o != nil && !GlogValidPublicKey(o.OwnerPubNext) {
		return refuse(GlogBadOwner, "the next owner key is not a valid key", nil)
	}
	// A move and a delete are the owner's alone (only the owner
	// deletes a group, as on main's conversation-delete).
	if c.Final != "" && !ownerValid {
		return refuse(GlogBadOwner, "a move or a delete is the owner's", nil)
	}
	if s := c.Set; s != nil && !glogSetHolds(p, s, log.SetGen+1) {
		return refuse(GlogBadSet, "the set is not a valid next set", nil)
	}
	if c.Rev != log.TailRev+1 || e.prevHash != log.TailHash {
		return refuse(GlogStale, "the log moved", map[string]interface{}{"tail_rev": log.TailRev, "tail_hash": log.TailHash})
	}
	if c.Root != nil && st.RootToday >= GlogRootEntriesPerDay {
		return refuse(GlogBudget, "the day's root entries are landed", map[string]interface{}{"reason": GlogBudgetRootEntries})
	}
	// A full checkpoint (2 MiB, downloaded by every member) is bounded per log
	// per day; judged here, after every signature in clear verified, so nobody
	// but a key holder meets or moves the bound. The owner key's are not.
	countFull := c.Full && !ownerValid
	if countFull && st.FullToday >= GlogFullCheckpointsPerDay {
		return refuse(GlogBudget, "the day's full checkpoints are landed", map[string]interface{}{"reason": GlogBudgetFullCheckpoints})
	}
	if cred.ownerCall != nil || underAdminCap {
		return glogVerdict{adminPaid: underAdminCap, countAdm: underAdminCap, countFull: countFull}
	}
	if len(hashes) < e.tokensNeed {
		return refuse(GlogBudget, "too few tokens", map[string]interface{}{"reason": GlogBudgetTokens})
	}
	for _, h := range hashes[:e.tokensNeed] {
		if st.Spent[h] {
			return refuse(GlogBudget, "a token is spent", map[string]interface{}{"reason": GlogBudgetTokens})
		}
	}
	return glogVerdict{spend: hashes[:e.tokensNeed], countFull: countFull}
}

// glogSetHolds is GLOG_BAD_SET's judgement: the next generation, one to
// 256 tokens, each a canonical prime-order point, none twice.
func glogSetHolds(p GlogPrimitives, s *GlogClearSet, wantGen int64) bool {
	if s.SetGen != wantGen || len(s.Tokens) < 1 || len(s.Tokens) > GlogMaxSetTokens {
		return false
	}
	seen := make(map[string]bool, len(s.Tokens))
	for _, t := range s.Tokens {
		h := glogHex(t)
		if seen[h] || !p.CheckGlogSetKey(t) {
			return false
		}
		seen[h] = true
	}
	return true
}

// glogTokenList is a set's tokens as the JSON array json_each reads (hex).
func glogTokenList(tokens [][]byte) string {
	out := make([]string, len(tokens))
	for i, t := range tokens {
		out[i] = glogHex(t)
	}
	return glogJSONList(out)
}

// --- group-log-append ----------------------------------------------------------

type GlogAppendRequest struct {
	LogID         string            `json:"log_id"`
	Rev           *int64            `json:"rev"`
	PrevHash      string            `json:"prev_hash"`
	Clear         string            `json:"clear"`
	Sealed        string            `json:"sealed"`
	RemovalSealed string            `json:"removal_sealed"`
	TokenPub      string            `json:"token_pub"`
	SigToken      string            `json:"sig_token"`
	OwnerCall     *GlogOwnerCall    `json:"owner_call"`
	WriteTokens   []json.RawMessage `json:"write_tokens"`
}

// glogHeaderMatches: the request's log id (and rev and prev_hash, when it names
// them) are the clear's own. On a refusal it has answered GLOG_MALFORMED.
func glogHeaderMatches(e *glogEntry, logID string, rev *int64, prevHash string) bool {
	if logID != e.logID || (rev != nil && *rev != e.clear.Rev) || (prevHash != "" && prevHash != e.prevHash) {
		AckReason(GlogMalformed, "header", false, nil)
		return false
	}
	return true
}

// parseGlogCredential reads an append's credential. On a refusal it has
// answered.
func parseGlogCredential(req *GlogAppendRequest, e *glogEntry) (*glogCredential, bool) {
	cred := &glogCredential{tokens: req.WriteTokens}
	tokenPath := req.TokenPub != "" || req.SigToken != ""
	if tokenPath == (req.OwnerCall != nil) {
		AckReason("VALIDATION_FAILED", glogReasonCredential, false, nil)
		return nil, false
	}
	if tokenPath {
		pub, ok := GlogHex32(req.TokenPub)
		if !ok {
			AckReason("VALIDATION_FAILED", "token_pub", false, nil)
			return nil, false
		}
		if cred.sigToken, ok = glogSig(req.SigToken); !ok {
			AckReason("VALIDATION_FAILED", "sig_token", false, nil)
			return nil, false
		}
		cred.tokenPub, cred.tokenHex = pub, req.TokenPub
	} else {
		oc, ok := parseGlogOwnerCall(req.OwnerCall)
		if !ok {
			AckReason("VALIDATION_FAILED", glogReasonOwnerCall, false, nil)
			return nil, false
		}
		cred.ownerCall = &oc
		if e.sigOwner == nil {
			AckError(GlogBadOwner, "an owner-key append carries the owner key's signature in its clear", false)
			return nil, false
		}
		if len(req.WriteTokens) > 0 {
			// An owner-key append pays with its own bound; tokens beside it would
			// be judged for nothing.
			AckReason("VALIDATION_FAILED", glogReasonUnusedOwnerToken, false, nil)
			return nil, false
		}
		if e.clear.EndsSelf {
			AckReason("VALIDATION_FAILED", glogReasonEndsSelfNoToken, false, nil)
			return nil, false
		}
	}
	if len(req.WriteTokens) > 0 && len(req.WriteTokens) != e.tokensNeed {
		AckReason("VALIDATION_FAILED", glogReasonWriteTokens, false, nil)
		return nil, false
	}
	if code, ok := glogKeyNeeds(e); !ok {
		AckError(code, "the entry's ops need a key its clear carries no signature of", false)
		return nil, false
	}
	return cred, true
}

// GlogAppend is group-log-append's main.
func GlogAppend(p GlogPrimitives, req GlogAppendRequest) {
	const fn = "group-log-append"
	e, ok := parseGlogEntry(req.Clear, req.Sealed, req.RemovalSealed)
	if !ok || !glogHeaderMatches(e, req.LogID, req.Rev, req.PrevHash) {
		return
	}
	if e.clear.Rev < 1 {
		AckReason(GlogMalformed, "rev", false, nil)
		return
	}
	cred, ok := parseGlogCredential(&req, e)
	if !ok {
		return
	}
	receiptSeed, ok := glogReceiptSeed()
	if !ok {
		return
	}
	nowMs := NowMillis()
	day := GlogDayOf(nowMs)
	if cred.ownerCall != nil && !glogClockHolds(cred.ownerCall.minute, nowMs) {
		return
	}
	var hashes []string
	if len(cred.tokens) > 0 {
		if hashes, ok = glogRedeem(p, fn, GlogLabelWrite, cred.tokens, nowMs); !ok {
			return
		}
	}
	// Each attempt reads the log afresh and is judged on it; a lost commit is
	// judged once more and answered by name (a twin that landed: its receipt).
	for attempt := 0; attempt < 2; attempt++ {
		st, err := readGlogAppendState(e, cred, hashes, day)
		if err != nil {
			AckDBError(fn+": step:read", err)
			return
		}
		if attempt == 0 && cred.ownerCall != nil && !glogOwnerAppendTaken(fn, e, cred, st.Log, nowMs) {
			return
		}
		v := judgeGlogAppend(p, e, cred, st, hashes, day)
		if v.dedupe != nil {
			glogAckDuplicate(v.dedupe)
			return
		}
		if v.refused() {
			glogRefuse(fn, v, e.logID, hashes, day)
			return
		}
		if attempt == 1 {
			break
		}
		landed, ok := commitGlogAppend(fn, e, cred, st, v, receiptSeed, day)
		if !ok || landed {
			return
		}
	}
	glogAckRaced(fn, "append")
}

// glogAckDuplicate answers a byte-identical retry with the entry it landed
// (the client's GlogAppendAnswer.duplicate).
func glogAckDuplicate(at *glogEntryAt) {
	AckOk(map[string]interface{}{"rev": at.Rev, "entry_hash": at.EntryHash, "receipt": at.Receipt,
		"tokens_spent": 0, "duplicate": true})
}

// glogOwnerAppendTaken takes an owner-key append's call once the log is read:
// GLOG_UNKNOWN, GLOG_GONE, then glogTakeOwnerCall's refusals. The call's
// request hash is H(appendMessage). ok=false: it has answered.
func glogOwnerAppendTaken(fn string, e *glogEntry, cred *glogCredential, log *glogLogRow, nowMs int64) bool {
	if log == nil {
		AckError(GlogUnknown, "no such log", false)
		return false
	}
	if log.State != "live" {
		AckErrorWithDetails(GlogGone, "the log has ended", false, map[string]interface{}{"state": log.State})
		return false
	}
	return glogTakeOwnerCallSized(fn, GlogFnAppend, e.logID, log, glogH(e.appendMsg), *cred.ownerCall, nowMs, e.size)
}

// glogRefuse charges a refusal and answers it.
func glogRefuse(fn string, v glogVerdict, logID string, hashes []string, day int64) {
	var ops []DBOp
	if v.chargeOne && len(hashes) > 0 {
		ops = append(ops, Exec(glogChargeOneSQL, hashes[0], day))
	}
	if v.countAdm {
		ops = append(ops, Exec(glogCountRefusedSQL, logID, day))
	}
	if len(ops) > 0 {
		if _, err := DBTransaction(ops); err != nil {
			AckDBError(fn+": step:charge", err)
			return
		}
	}
	AckErrorWithDetails(v.code, v.message, v.retryable, v.details)
}

// readGlogAppendState reads what an append is judged on, in one batch from the
// leader.
func readGlogAppendState(e *glogEntry, cred *glogCredential, hashes []string, day int64) (glogAppendState, error) {
	var logs []glogLogRow
	var at []glogEntryAt
	var tokens []struct {
		TokenPub string `json:"token_pub"`
	}
	var counts []struct {
		Kind string `json:"kind"`
		N    int64  `json:"n"`
	}
	var spent []struct {
		TokenHash string `json:"token_hash"`
	}
	err := DBQueryBatchInto([]DBOp{
		Query(glogLogSQL, e.logID),
		Query(glogEntryAtSQL, e.logID, e.clear.Rev),
		Query(glogTokenInSetSQL, e.logID, cred.tokenHex),
		Query(glogDayCountsSQL, e.logID, day, day, day),
		Query(glogSpentAnySQL, glogJSONList(hashes)),
	}, []interface{}{&logs, &at, &tokens, &counts, &spent})
	if err != nil {
		return glogAppendState{}, err
	}
	st := glogAppendState{TokenInSet: len(tokens) > 0 && cred.tokenHex != "", Spent: map[string]bool{}}
	if len(logs) > 0 {
		st.Log = &logs[0]
	}
	if len(at) > 0 {
		st.AtRev = &at[0]
	}
	for _, c := range counts {
		switch c.Kind {
		case "admin_day":
			st.AdminToday = c.N
		case "root_day":
			st.RootToday = c.N
		case "full_day":
			st.FullToday = c.N
		}
	}
	for _, s := range spent {
		st.Spent[s.TokenHash] = true
	}
	return st, nil
}

// glogJSONList is a list as the JSON array json_each reads.
func glogJSONList(items []string) string {
	if items == nil {
		items = []string{}
	}
	b, err := json.Marshal(items)
	if err != nil {
		panic("glogJSONList: " + err.Error())
	}
	return string(b)
}

// glogNullable is a value that may be absent as a statement's argument.
func glogNullable(b []byte, enc func([]byte) string) interface{} {
	if b == nil {
		return nil
	}
	return enc(b)
}

func glogFlag(b bool) int {
	if b {
		return 1
	}
	return 0
}

// glogEntryInsert is the entry's row, landed under the commit's mark.
func glogEntryInsert(e *glogEntry, cred *glogCredential, receipt string, day int64, mark string) DBOp {
	return Exec(glogEntryInsertSQL, e.logID, e.clear.Rev, glogB64Enc(e.clearRaw), glogB64Enc(e.sealed),
		glogNullable(e.removal, glogB64Enc), e.prevHash, glogHex(e.entryHash), glogHex(glogH(e.sealed)),
		glogHex(glogH(e.removal)), glogNullable(cred.tokenPub, glogHex), glogNullable(cred.sigToken, glogB64Enc),
		receipt, e.size, len(e.clearRaw), glogFlag(e.removal != nil), glogFlag(e.isRekey()), glogFlag(e.isRoot()),
		glogFlag(e.isKeychain()), glogFlag(e.isOwnerChange()), day, e.logID, mark)
}

// glogCountOwnerBytesSQL adds a landed owner-key entry's stored size to the
// log's owner-key bytes of the day (GlogOwnerBytesPerDay). Args: log_id, day,
// size, log_id, mark.
const glogCountOwnerBytesSQL = `INSERT INTO group_log_counters (log_id, kind, period, n)
 SELECT ?, 'owner_bytes_day', ?, ? WHERE ` + glogLandedSQL + `
 ON CONFLICT(log_id, kind, period) DO UPDATE SET n = n + excluded.n`

// commitGlogAppend commits a landing. landed=false: the guard did not hold
// (lost the CAS or a race); ok=false: it has answered (a failure).
func commitGlogAppend(fn string, e *glogEntry, cred *glogCredential, st glogAppendState, v glogVerdict, receiptSeed []byte, day int64) (landed, ok bool) {
	mark, ok := glogMarkOrFail(fn)
	if !ok {
		return false, false
	}
	log, c := st.Log, e.clear
	logID, rev := e.logID, c.Rev
	entryHash := glogHex(e.entryHash)
	receipt := glogB64Enc(glogSign(receiptSeed, GlogReceiptMsg(c.LogID, rev, e.entryHash)))

	setGen, adminPub, adminGen, ownerPub, ownerGen := log.SetGen, log.AdminPub, log.AdminGen, log.OwnerPub, log.OwnerGen
	if c.Set != nil {
		setGen = c.Set.SetGen
	}
	if c.Admin != nil {
		adminPub, adminGen = glogHex(c.Admin.AdminPubNext), c.Admin.AdminGen
	}
	if c.Owner != nil {
		ownerPub, ownerGen = glogHex(c.Owner.OwnerPubNext), c.Owner.OwnerGen
	}
	state := "live"
	var finalDay interface{}
	switch c.Final {
	case "delete":
		state, finalDay = "deleted", day
	case "move":
		state, finalDay = "moved", day
	}
	tokenCheck := glogFlag(cred.ownerCall == nil)
	spendList := glogJSONList(v.spend)

	ops := []DBOp{
		Exec(glogAppendHeadSQL, rev, entryHash, setGen, adminPub, adminGen, ownerPub, ownerGen, state, finalDay, mark, day,
			logID, log.TailRev, log.TailHash,
			tokenCheck, logID, cred.tokenHex,
			spendList,
			glogFlag(c.Root != nil), logID, day, GlogRootEntriesPerDay,
			glogFlag(v.adminPaid), logID, day, GlogAdminRekeysPerDay,
			glogFlag(v.countFull), logID, day, GlogFullCheckpointsPerDay),
		glogEntryInsert(e, cred, receipt, day, mark),
	}
	if len(v.spend) > 0 {
		ops = append(ops, Exec(glogSpendSQL, day, spendList, logID, mark))
	}
	if c.Root != nil {
		ops = append(ops, Exec(glogCountLandedSQL, logID, "root_day", day, logID, mark))
	}
	if v.adminPaid {
		ops = append(ops, Exec(glogCountLandedSQL, logID, "admin_day", day, logID, mark))
	}
	if v.countFull {
		ops = append(ops, Exec(glogCountLandedSQL, logID, "full_day", day, logID, mark))
	}
	if cred.ownerCall != nil {
		// The owner key's bytes of the day (glogcred.go), moved where the
		// entry landed.
		ops = append(ops, Exec(glogCountOwnerBytesSQL, logID, day, e.size, logID, mark))
	}
	if c.Final != "" {
		ops = append(ops,
			Exec(glogFinalEntriesSQL, logID, rev, logID, mark),
			Exec(glogFinalStripChainSQL, logID, rev, logID, mark),
			Exec(glogFinalTokensSQL, logID, logID, mark),
			Exec(glogFinalSlotsSQL, logID, logID, mark),
			Exec(glogFinalSlotsPrevSQL, logID, logID, mark),
			Exec(glogFinalBoxesSQL, logID, logID, mark))
	} else {
		if c.Set != nil {
			ops = append(ops,
				Exec(glogSlotsPrevClearSQL, logID, logID, mark),
				Exec(glogSlotsToPrevSQL, logID, logID, mark),
				Exec(glogSlotsClearSQL, logID, logID, mark),
				Exec(glogTokensClearSQL, logID, logID, mark),
				Exec(glogTokensInsertSQL, logID, c.Set.SetGen, glogTokenList(c.Set.Tokens), logID, mark),
				Exec(glogBoxesAgeSQL, logID, c.Set.SetGen-1, logID, mark))
		}
		if c.EndsSelf {
			ops = append(ops, Exec(glogTokenDropSQL, logID, cred.tokenHex, logID, mark))
		}
	}
	res, err := DBTransaction(ops)
	if err != nil {
		AckDBError(fn+": step:commit", err)
		return false, false
	}
	if res.At(0).RowsAffected != 1 {
		return false, true
	}
	AckOk(map[string]interface{}{"rev": rev, "entry_hash": entryHash, "receipt": receipt,
		"tokens_spent": len(v.spend), "duplicate": false})
	return true, true
}

// --- group-log-create ----------------------------------------------------------

type GlogCreateRequest struct {
	LogID       string            `json:"log_id"`
	Clear       string            `json:"clear"`
	Sealed      string            `json:"sealed"`
	TokenPub    string            `json:"token_pub"`
	SigToken    string            `json:"sig_token"`
	WriteTokens []json.RawMessage `json:"write_tokens"`
}

// glogGenesisHolds: entry 0's clear sets everything the log starts with:
// rev 0 on a zero prev_hash, the first set (generation 0), the admin
// key and the owner key (generation 0 each), and the first root (seq 0, zero
// prev), signed in its clear by both genesis keys. No leave, no key rotation,
// no end, no restate.
func glogGenesisHolds(e *glogEntry) bool {
	c, zero := e.clear, make([]byte, 32)
	return c.Rev == 0 && bytes.Equal(c.PrevHash, zero) &&
		c.Set != nil && c.Admin != nil && c.Admin.AdminGen == 0 && c.Owner != nil && c.Owner.OwnerGen == 0 &&
		c.Root != nil && c.Root.RootSeq == 0 && bytes.Equal(c.Root.PrevRootHash, zero) &&
		!c.Restate && !c.EndsSelf && !c.Keys && c.Final == "" && e.sigAdmin != nil && e.sigOwner != nil
}

// GlogCreate is group-log-create's main: the log, entry 0 and the first set,
// signed in its clear by the genesis owner and admin keys and appended by a
// token of the first set (glogWire.ts: the creator's token signs
// appendMessage(log_id, 0, zero, genesis)), paid with write tokens. Idempotent:
// the same genesis for an existing log id answers its receipt; any other is
// GLOG_STALE.
func GlogCreate(p GlogPrimitives, req GlogCreateRequest) {
	const fn = "group-log-create"
	e, ok := parseGlogEntry(req.Clear, req.Sealed, "")
	if !ok || !glogHeaderMatches(e, req.LogID, nil, "") {
		return
	}
	if !glogGenesisHolds(e) {
		AckReason(GlogMalformed, "genesis", false, nil)
		return
	}
	tokenPub, ok := GlogHex32(req.TokenPub)
	if !ok {
		AckReason("VALIDATION_FAILED", "token_pub", false, nil)
		return
	}
	sigToken, ok := glogSig(req.SigToken)
	if !ok {
		AckReason("VALIDATION_FAILED", "sig_token", false, nil)
		return
	}
	if len(req.WriteTokens) != e.tokensNeed {
		AckReason("VALIDATION_FAILED", glogReasonWriteTokens, false, nil)
		return
	}
	receiptSeed, ok := glogReceiptSeed()
	if !ok {
		return
	}
	nowMs := NowMillis()
	day := GlogDayOf(nowMs)
	hashes, ok := glogRedeem(p, fn, GlogLabelWrite, req.WriteTokens, nowMs)
	if !ok {
		return
	}
	cred := &glogCredential{tokenPub: tokenPub, tokenHex: req.TokenPub, sigToken: sigToken}
	for attempt := 0; attempt < 2; attempt++ {
		st, err := readGlogAppendState(e, cred, hashes, day)
		if err != nil {
			AckDBError(fn+": step:read", err)
			return
		}
		v := judgeGlogCreate(p, e, cred, st, hashes)
		if v.dedupe != nil {
			glogAckDuplicate(v.dedupe)
			return
		}
		if v.refused() {
			glogRefuse(fn, v, e.logID, hashes, day)
			return
		}
		landed, ok := commitGlogCreate(fn, e, cred, hashes[:e.tokensNeed], receiptSeed, day)
		if !ok || landed {
			return
		}
	}
	glogAckRaced(fn, "create")
}

// judgeGlogCreate judges a create against what stands at its log id (pure).
func judgeGlogCreate(p GlogPrimitives, e *glogEntry, cred *glogCredential, st glogAppendState, hashes []string) glogVerdict {
	refuse := func(code, msg string, details map[string]interface{}) glogVerdict {
		return glogVerdict{code: code, message: msg, details: details, chargeOne: true}
	}
	if st.Log != nil {
		// The genesis receipt stands while entry 0 does (a root entry, kept for
		// the log's life; a final entry drops it, and the log is another by then).
		if st.Log.GenesisHash == glogHex(e.entryHash) && st.AtRev != nil && st.AtRev.EntryHash == st.Log.GenesisHash {
			return glogVerdict{dedupe: st.AtRev}
		}
		return refuse(GlogStale, "the log id is taken", map[string]interface{}{"tail_rev": st.Log.TailRev, "tail_hash": st.Log.TailHash})
	}
	c := e.clear
	if !GlogValidPublicKey(c.Owner.OwnerPubNext) || !VerifyEd25519Strict(e.sigOwner, GlogOwnerSigMsg(e.body), c.Owner.OwnerPubNext) {
		return refuse(GlogBadOwner, "the genesis owner key did not sign the genesis", nil)
	}
	if !GlogValidPublicKey(c.Admin.AdminPubNext) || !VerifyEd25519Strict(e.sigAdmin, GlogAdminSigMsg(e.body), c.Admin.AdminPubNext) {
		return refuse(GlogBadAdmin, "the genesis admin key did not sign the genesis", nil)
	}
	if !glogSetHolds(p, c.Set, 0) {
		return refuse(GlogBadSet, "the first set is not valid", nil)
	}
	inSet := false
	for _, t := range c.Set.Tokens {
		inSet = inSet || bytes.Equal(t, cred.tokenPub)
	}
	if !inSet {
		return refuse(GlogNotInSet, "the appending token is not in the first set", nil)
	}
	if !VerifyEd25519Strict(cred.sigToken, e.appendMsg, cred.tokenPub) {
		return refuse(GlogBadSignature, "the token did not sign the genesis", nil)
	}
	for _, h := range hashes[:e.tokensNeed] {
		if st.Spent[h] {
			return refuse(GlogBudget, "a token is spent", map[string]interface{}{"reason": GlogBudgetTokens})
		}
	}
	return glogVerdict{spend: hashes[:e.tokensNeed]}
}

// commitGlogCreate commits a new log: its row (where none stands and the
// tokens are unspent), entry 0, the first set, the spend, the root count.
func commitGlogCreate(fn string, e *glogEntry, cred *glogCredential, spend []string, receiptSeed []byte, day int64) (landed, ok bool) {
	mark, ok := glogMarkOrFail(fn)
	if !ok {
		return false, false
	}
	c := e.clear
	logID := e.logID
	entryHash := glogHex(e.entryHash)
	receipt := glogB64Enc(glogSign(receiptSeed, GlogReceiptMsg(c.LogID, 0, e.entryHash)))
	spendList := glogJSONList(spend)
	res, err := DBTransaction([]DBOp{
		Exec(glogCreateSQL, logID, glogB64Enc(e.clearRaw), entryHash, glogHex(c.Owner.OwnerPubNext), glogHex(c.Admin.AdminPubNext),
			entryHash, mark, day, day, spendList),
		glogEntryInsert(e, cred, receipt, day, mark),
		Exec(glogTokensInsertSQL, logID, 0, glogTokenList(c.Set.Tokens), logID, mark),
		Exec(glogSpendSQL, day, spendList, logID, mark),
		Exec(glogCountLandedSQL, logID, "root_day", day, logID, mark),
	})
	if err != nil {
		AckDBError(fn+": step:commit", err)
		return false, false
	}
	if res.At(0).RowsAffected != 1 {
		return false, true
	}
	AckOk(map[string]interface{}{"rev": 0, "entry_hash": entryHash, "receipt": receipt,
		"tokens_spent": len(spend), "duplicate": false})
	return true, true
}
