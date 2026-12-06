// intro-issue — handler for the `intro.issue` op.
//
// A first contact deposits through an intro door and pays with an intro token;
// a private lookup (directory-evaluate, directory-find) pays with a LOOKUP
// token, a background @handle confirmation (verifyHandle) with a VERIFY token, and a device link's relay (link-relay open) a LINK
// token. The request names its `purpose`, "intro", "lookup", "verify" or
// "link": each has its own day's budget and its own row of the day's count, so
// looking someone up never spends the tokens a first deposit needs, and the
// checks a screen runs never spend the person's searches. intro, lookup and
// link each have their own root key (introvoprf.DeriveIntroRoot /
// DeriveLookupRoot / DeriveLinkRoot, all from INTRO_OPRF_SEED); a verify batch
// is evaluated under the LOOKUP root and LookupInfo, exactly as a lookup batch,
// so a verify token IS a lookup token when it is spent: directory-evaluate takes
// it unchanged and cannot tell a check from a search (a check's token is never
// spent on a find, as it never was). The separation is the budget's and the
// client wallet's alone. A request without a purpose is refused by name: there
// is no default.
//
// The account gets its tokens here, BLIND: it sends blinded elements, the
// server evaluates them under the purpose's root with the month as the public
// info, with one batched DLEQ proof (RFC 9497 POPRF, ristretto255-SHA512;
// serverless/introvoprf poprf.go), and the client unblinds and checks the proof
// against the tweaked key of the root it pinned under that month. The answer
// names the root by its key id (`key_id`). So the server learns that this
// account took n tokens today, and cannot tell which redemption
// (mailbox-deposit) spends which of them.
//
// THE BUDGET, two rules (budgetRule):
//
//   - PER DEVICE (intro, lookup, verify): each device may take its own figure a
//     UTC day — intro FREE 20, PREMIUM and VIP 60 (oh.IntroTokensPerDay, the
//     tier read strictly), lookup 25 and verify 30 every tier alike
//     (oh.LookupTokensPerDevicePerDay, oh.VerifyTokensPerDevicePerDay) — a device linked during the day included, the same day. The
//     account takes at most that figure × oh.WireMaxDevicesPerAccount (the
//     device limit: intro 100 / 300, lookup 125, verify 150) over ALL its rows
//     of the day, removed devices included: a removal never starves the others,
//     and a link → Forget → link cycle cannot pass the account's cap. The
//     standing count is not read into these.
//   - SHARED (link): 5 a day for every tier (oh.LinkTokensPerDay).
//     The day's budget is the ACCOUNT's, shared by its devices: each standing
//     device (the AnChat device the session is bound to, as a mailbox is) may
//     take at most ceil(budget / devices that stand) a day, and the account's
//     total never exceeds the budget. A device removed during the day keeps its
//     rows: the others' shares grow with the count, never past what is left of
//     the total.
//
// Counted per (account, device, purpose, day). The server learns nothing it did
// not know: the session's device and the roster. The request must ask for
// exactly what is left of this device's figure (min(share − device_today,
// account cap − account_today)): the whole of it the first time, a top-up after
// an upgrade or a removal. A count that differs is INTRO_COUNT_MISMATCH with the
// count expected; nothing left is the same code with the reason `issued_today`,
// the wait to the next UTC day, and which bound is spent (`spent`): "device",
// this device's own figure, or "account", the account's day (its cap, or a
// shared day's total) — two facts, never one answer.
//
// A CLIENT WRITE: the same request sent again — a
// lost answer — gets the answer it was first given, so a lost answer never
// loses the day's tokens. Its key is the day and the digest of the blinded
// elements (a top-up the same day is another request, with other elements);
// the commit holds the bounds it was judged within (guard): a per-device day
// commits only while this device's count + n stays within its figure and the
// account's count + n within its cap, as the commit finds them, so two devices
// refilling at once under the cap are both issued and nothing passes either
// bound; a shared day commits only on the counts its share was read from. A
// batch the guard holds back is INTRO_COUNT_MISMATCH `issued_concurrently`. The intro ROOT's public key is recorded at the
// month's first issuance (`intro_keys`, keyed by the month): which root the
// month's intro tokens were issued under, so a seed rotation is visible month by
// month against the pins (a lookup root is not recorded there). No private key
// is ever stored: it is derived from the owner's secret INTRO_OPRF_SEED for each
// call.
package main

import (
	"encoding/base64"
	"errors"
	"strconv"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	Purpose  string   `json:"purpose"`
	KeyEpoch int64    `json:"key_epoch"`
	Blinded  []string `json:"blinded"`
}

const (
	// deviceIssuedSQL: what this device took of the purpose today.
	deviceIssuedSQL = `SELECT COALESCE(SUM(tokens), 0) AS tokens FROM intro_issued
	 WHERE user_id = ? AND device_id = ? AND day = ? AND purpose = ?`
	// accountIssuedSQL: what all the account's devices took of it today, a
	// device removed since included.
	accountIssuedSQL = `SELECT COALESCE(SUM(tokens), 0) AS tokens FROM intro_issued
	 WHERE user_id = ? AND day = ? AND purpose = ?`
	// standingDevicesSQL: the account's devices that stand — a credential not
	// lapsed (the database clock, as DeviceStanding judges it) and not revoked.
	standingDevicesSQL = `SELECT COUNT(*) AS n FROM device_credentials c
	 WHERE c.user_id = ?
	   AND c.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
	   AND NOT EXISTS (SELECT 1 FROM revoked_devices r WHERE r.user_id = c.user_id AND r.device_id = c.device_id)`
	// sharedGuardSQL (a shared day: link): the two counts the request was
	// judged on still stand. A share is ceil(budget / devices) judged on the
	// counts read, so a commit holds them exactly.
	sharedGuardSQL = `COALESCE((SELECT SUM(tokens) FROM intro_issued WHERE user_id = ? AND device_id = ? AND day = ? AND purpose = ?), 0) = ?
	 AND COALESCE((SELECT SUM(tokens) FROM intro_issued WHERE user_id = ? AND day = ? AND purpose = ?), 0) = ?`
	// perDeviceGuardSQL (intro, lookup, verify): the batch still fits both
	// bounds as the commit finds them — this device's count + n within its
	// figure, the account's count + n within its cap. Not the counts read: a
	// sibling device that committed meanwhile, the account still under its cap,
	// takes nothing from this one, and an overrun of either bound is refused.
	perDeviceGuardSQL = `COALESCE((SELECT SUM(tokens) FROM intro_issued WHERE user_id = ? AND device_id = ? AND day = ? AND purpose = ?), 0) + ? <= ?
	 AND COALESCE((SELECT SUM(tokens) FROM intro_issued WHERE user_id = ? AND day = ? AND purpose = ?), 0) + ? <= ?`
)

// issuer is the purpose's root as this function uses it for a month: the root's
// public key and key id, and its batched blind evaluation under the month's
// info. A variable, so a test drives the function without the curve
// (introvoprf's own tests hold the curve to the RFC vectors).
type issuer struct {
	publicKey [32]byte
	keyID     string
	evaluate  func(blinded [][]byte) (evaluated [][]byte, proof []byte, err error)
}

var deriveIssuer = func(seed []byte, purpose string, epoch uint32) (issuer, error) {
	var derive func([]byte) (introvoprf.RootKey, error)
	var info []byte
	switch purpose {
	case oh.TokenPurposeIntro:
		derive, info = introvoprf.DeriveIntroRoot, introvoprf.IntroInfo(epoch)
	case oh.TokenPurposeLookup, oh.TokenPurposeVerify:
		// A verify token is a lookup token at spend time: the lookup root and
		// the lookup info.
		derive, info = introvoprf.DeriveLookupRoot, introvoprf.LookupInfo(epoch)
	case oh.TokenPurposeLink:
		derive, info = introvoprf.DeriveLinkRoot, introvoprf.LinkInfo(epoch)
	default:
		return issuer{}, errUnknownPurpose
	}
	k, err := derive(seed)
	if err != nil {
		return issuer{}, err
	}
	return issuer{publicKey: k.PublicKey, keyID: k.KeyID, evaluate: func(blinded [][]byte) ([][]byte, []byte, error) {
		return k.BlindEvaluateBatch(blinded, info)
	}}, nil
}

// errUnknownPurpose: a purpose with no root. main refuses it before it gets here.
var errUnknownPurpose = errors.New("intro-issue: a purpose with no root")

// errInvalidElement is introvoprf's refusal of a blinded element that is not a
// canonical, non-identity ristretto255 encoding.
var errInvalidElement = introvoprf.ErrInvalidElement

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if req.Purpose != oh.TokenPurposeIntro && req.Purpose != oh.TokenPurposeLookup &&
		req.Purpose != oh.TokenPurposeVerify && req.Purpose != oh.TokenPurposeLink {
		oh.AckReason("VALIDATION_FAILED", "purpose", false, nil)
		return
	}
	if len(req.Blinded) < 1 || len(req.Blinded) > oh.IntroTokensPerDayPaid {
		oh.AckReason("VALIDATION_FAILED", "blinded", false, nil)
		return
	}
	deviceID, ok := oh.RequireOwnActiveDevice(caller)
	if !ok {
		return
	}
	blinded := make([][]byte, len(req.Blinded))
	for i, b := range req.Blinded {
		raw, err := base64.StdEncoding.Strict().DecodeString(b)
		if err != nil || len(raw) != introvoprf.ElementBytes {
			oh.AckReason("VALIDATION_FAILED", "blinded_element", false, nil)
			return
		}
		blinded[i] = raw
	}
	nowMs := oh.NowMillis()
	current := oh.IntroKeyEpoch(nowMs)
	if req.KeyEpoch != int64(current) {
		oh.AckReason("INTRO_EPOCH_MISMATCH", "key_epoch", false, map[string]interface{}{"current": current})
		return
	}
	seed, reason := oh.IntroSeed()
	if reason != "" {
		oh.AckIntroSeedRefusal(reason)
		return
	}
	day := oh.UTCDay(nowMs / 60000)
	digest, err := oh.RequestDigest(req)
	if err != nil {
		oh.LogError("intro-issue: step:digest")
		oh.AckError("SERVER_ERROR", "the request could not be digested", false)
		return
	}
	w, done := oh.BeginWrite("intro.issue", caller, oh.RequestKey(req.Purpose, strconv.FormatInt(day, 10), digest), req)
	if done {
		return
	}
	// A suspended account takes LINK tokens (its own new
	// device) and nothing that reaches someone new: intro, lookup and verify
	// are refused ACCOUNT_SUSPENDED. After the write's record, so a batch
	// issued before the suspension is answered as it was.
	if !oh.TokenPurposeOpenToSuspended(req.Purpose) && !oh.AckUnlessNotSuspended(caller) {
		return
	}
	rule, ok := dayBudget(caller, req.Purpose)
	if !ok {
		return
	}
	var devCount, accCount []struct {
		Tokens int `json:"tokens"`
	}
	var devices []struct {
		N int `json:"n"`
	}
	if err := oh.DBQueryBatchInto([]oh.DBOp{
		oh.Query(deviceIssuedSQL, caller, deviceID, day, req.Purpose),
		oh.Query(accountIssuedSQL, caller, day, req.Purpose),
		oh.Query(standingDevicesSQL, caller),
	}, []interface{}{&devCount, &accCount, &devices}); err != nil {
		oh.AckDBError("intro-issue: step:issued_read", err)
		return
	}
	if len(devCount) != 1 || len(accCount) != 1 || len(devices) != 1 || devices[0].N < 1 {
		// The caller's own device stands (RequireOwnActiveDevice), so the
		// roster counts at least it: anything else is a read that did not answer.
		oh.LogError("intro-issue: step:issued_read malformed")
		oh.AckError("STORAGE_ERROR", "the day's counts could not be read", true)
		return
	}
	deviceAlready, accountAlready := devCount[0].Tokens, accCount[0].Tokens
	expected, spent := deviceShareLeft(rule, devices[0].N, deviceAlready, accountAlready)
	if expected <= 0 {
		oh.AckReason("INTRO_COUNT_MISMATCH", "issued_today", true, map[string]interface{}{
			"expected": 0, "retry_after": oh.SecondsToNextUTCDay(nowMs), "spent": spent})
		return
	}
	if len(blinded) != expected {
		oh.AckReason("INTRO_COUNT_MISMATCH", "count", false, map[string]interface{}{"expected": expected})
		return
	}
	key, err := deriveIssuer(seed, req.Purpose, current)
	if err != nil {
		oh.LogError("intro-issue: step:derive failed")
		oh.AckError("SERVER_ERROR", "the root key could not be derived", false)
		return
	}
	evaluated, proof, err := key.evaluate(blinded)
	if err == errInvalidElement {
		oh.AckReason("VALIDATION_FAILED", "blinded_element", false, nil)
		return
	}
	if err != nil {
		oh.LogError("intro-issue: step:evaluate failed")
		oh.AckError("SERVER_ERROR", "the batch could not be evaluated", false)
		return
	}
	out := make([]string, len(evaluated))
	for i, e := range evaluated {
		out[i] = base64.StdEncoding.EncodeToString(e)
	}
	nowMin := nowMs / 60000
	applied := w.Applied()
	change := []oh.DBOp{
		oh.Exec(`INSERT INTO intro_issued (user_id, device_id, day, purpose, tokens) SELECT ?, ?, ?, ?, ? WHERE `+applied.SQL+`
		 ON CONFLICT(user_id, device_id, day, purpose) DO UPDATE SET tokens = tokens + excluded.tokens`,
			append([]interface{}{caller, deviceID, day, req.Purpose, len(blinded)}, applied.Args...)...),
	}
	if req.Purpose == oh.TokenPurposeIntro {
		change = append(change, oh.Exec(`INSERT INTO intro_keys (key_epoch, public_key, published_min) SELECT ?, ?, ? WHERE `+applied.SQL+`
		 ON CONFLICT(key_epoch) DO NOTHING`,
			append([]interface{}{current, base64.StdEncoding.EncodeToString(key.publicKey[:]), nowMin}, applied.Args...)...))
	}
	// The commit holds the bounds the batch was judged within: a per-device
	// day by its two limits, a shared day by the counts its share was read from.
	var guard oh.Cond
	if rule.perDevice != 0 {
		guard = oh.Cond{SQL: perDeviceGuardSQL, Args: []interface{}{caller, deviceID, day, req.Purpose, len(blinded), rule.perDevice,
			caller, day, req.Purpose, len(blinded), rule.account}}
	} else {
		guard = oh.Cond{SQL: sharedGuardSQL, Args: []interface{}{caller, deviceID, day, req.Purpose, deviceAlready,
			caller, day, req.Purpose, accountAlready}}
	}
	w.Commit(oh.Write{
		Guard:  guard,
		Change: change,
	}, oh.Done(map[string]interface{}{
		"key_epoch": current, "key_id": key.keyID, "evaluated": out, "proof": base64.StdEncoding.EncodeToString(proof),
	}), oh.Refused("INTRO_COUNT_MISMATCH", "issued_concurrently"))
}

// budgetRule is a purpose's day. account is the most the account takes over
// all its devices; perDevice, when not 0, the most one device takes (intro,
// lookup, verify), and when 0 the account's day is shared by its standing
// devices (link).
type budgetRule struct {
	account   int
	perDevice int
}

// perDeviceRule is a per-device purpose's day: `n` per device, the account
// capped at n × the device limit (oh.WireMaxDevicesPerAccount), so a device
// removed and linked again cannot take the day again past the cap.
func perDeviceRule(n int) budgetRule {
	return budgetRule{account: n * oh.WireMaxDevicesPerAccount, perDevice: n}
}

// dayBudget is the day's rule of a purpose: an intro token's per device by the
// caller's tier (read strictly: a failed read is said, retryable, never FREE),
// a lookup or verify token's per device, every tier alike; a link token's the
// same for every tier, shared. An unknown purpose is refused (main refuses it
// first). On a failure it has answered.
func dayBudget(caller, purpose string) (budgetRule, bool) {
	switch purpose {
	case oh.TokenPurposeLookup:
		return perDeviceRule(oh.LookupTokensPerDevicePerDay), true
	case oh.TokenPurposeVerify:
		return perDeviceRule(oh.VerifyTokensPerDevicePerDay), true
	case oh.TokenPurposeLink:
		return budgetRule{account: oh.LinkTokensPerDay}, true
	case oh.TokenPurposeIntro:
		tier, ok := oh.ResolveTierStrict(caller)
		if !ok {
			oh.AckError("STORAGE_ERROR", "could not read the caller's tier", true)
			return budgetRule{}, false
		}
		return perDeviceRule(oh.IntroTokensPerDay(tier)), true
	}
	oh.AckReason("VALIDATION_FAILED", "purpose", false, nil)
	return budgetRule{}, false
}

// What a spent day names as its bound (`spent` of an `issued_today` refusal).
const (
	spentDevice  = "device"
	spentAccount = "account"
)

// deviceShareLeft is how many tokens of a purpose this device may take now:
// what is left of its figure (its own per-device figure, or its share of a
// shared day, ceil(account / devices)), and never more than what is left of
// the account's day. spent names the bound that holds it: spentAccount when the
// account's day is what limits it (or is spent too), else spentDevice.
func deviceShareLeft(rule budgetRule, devices, deviceAlready, accountAlready int) (left int, spent string) {
	share := rule.perDevice
	if share == 0 {
		share = (rule.account + devices - 1) / devices
	}
	left, spent = share-deviceAlready, spentDevice
	if rest := rule.account - accountAlready; rest < left || rest <= 0 {
		left, spent = rest, spentAccount
	}
	return left, spent
}
