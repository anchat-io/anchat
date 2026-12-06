//go:build !wasip1

// The day's intro tokens, blind, within the tier's budget, once per request; the day's lookup tokens under their own key and budget.
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

var clock = time.Date(2026, 11, 8, 23, 0, 0, 0, time.UTC).UnixMilli()

// The purpose's root under the month, stood in as the spec pins its interface: it evaluates each element to a recognisable value and refuses an
// element of all zero bytes as introvoprf refuses a non-canonical one.
var derived []uint32
var derivedFor []string

func stubIssuer(seed []byte, purpose string, epoch uint32) (issuer, error) {
	derived = append(derived, epoch)
	derivedFor = append(derivedFor, purpose)
	var pk [32]byte
	pk[0] = 0x77
	return issuer{publicKey: pk, keyID: "77" + purpose, evaluate: func(b [][]byte) ([][]byte, []byte, error) {
		out := make([][]byte, len(b))
		for i, e := range b {
			if e[0] == 0 {
				return nil, nil, errInvalidElement
			}
			out[i] = append([]byte{0xee}, e[1:]...)
		}
		return out, make([]byte, 64), nil
	}}, nil
}

func blindedList(n int, first byte) []string {
	out := make([]string, n)
	for i := range out {
		e := make([]byte, 32)
		e[0], e[1] = first, byte(i)
		out[i] = base64.StdEncoding.EncodeToString(e)
	}
	return out
}

func body(epoch int, blinded []string) string { return bodyFor("intro", epoch, blinded) }

func bodyFor(purpose string, epoch int, blinded []string) string {
	b, _ := json.Marshal(map[string]interface{}{"purpose": purpose, "key_epoch": epoch, "blinded": blinded})
	return string(b)
}

// account scripts a finished caller of `tier`, on the standing device ios-a,
// the account's only device, that was issued `already` today.
func account(tier string, already int) { devices(tier, already, already, 1) }

// devices scripts a finished caller of `tier` on the standing device ios-a,
// with `n` standing devices on the account: this device took `mine` today and
// the account `all`.
func devices(tier string, mine, all, n int) {
	oh.CallerOfDevice()
	oh.Host.ClockMs = clock
	oh.Host.Secrets[oh.IntroSeedSecret] = strings.Repeat("ab", 32)
	deriveIssuer = stubIssuer
	derived, derivedFor = nil, nil
	subs := `{"rows":[]}`
	if tier != "FREE" {
		subs = `{"rows":[{"tier":"` + tier + `"}]}`
	}
	oh.Host.QueryResults = append(oh.Host.QueryResults, oh.NoRecord, `{"rows":[{"preferences":""}]}`, subs)
	oh.Host.BatchResults = append(oh.Host.BatchResults, counts(mine, all, n))
	oh.Host.TxResults = []string{oh.TxAuto}
}

func counts(mine, all, n int) string {
	return oh.BatchOf([]map[string]interface{}{{"tokens": mine}}, []map[string]interface{}{{"tokens": all}},
		[]map[string]interface{}{{"n": n}})
}

func TestIssue_aFullDaysBatchEvaluatedAndRecorded(t *testing.T) {
	account("FREE", 0)
	out := oh.RunMain(t, main, body(202611, blindedList(20, 1)))
	var a struct {
		Result struct {
			KeyEpoch  int      `json:"key_epoch"`
			KeyID     string   `json:"key_id"`
			Evaluated []string `json:"evaluated"`
			Proof     string   `json:"proof"`
		} `json:"result"`
	}
	// MUTATION: the answer without the root's key id — the client cannot tell
	// which pinned root to verify against, and refuses it.
	if err := json.Unmarshal([]byte(out), &a); err != nil || a.Result.KeyEpoch != 202611 || a.Result.KeyID != "77intro" ||
		len(a.Result.Evaluated) != 20 || a.Result.Proof == "" {
		t.Fatalf("twenty evaluated with one proof: %s", out)
	}
	if len(derived) != 1 || derived[0] != 202611 {
		t.Fatalf("the month's key: %v", derived)
	}
	ops := oh.CommitWith(t, "INSERT INTO intro_issued", "INSERT INTO intro_keys", "INSERT INTO idempotency_log")
	// MUTATION: the guard dropped — two batches sent at once both issued.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO idempotency_log"), "COALESCE((SELECT SUM(tokens) FROM intro_issued") {
		t.Fatal("the count judged on is held in the commit")
	}
	day := clock / 60000 / 1440
	if got := oh.ArgsOf(ops, "INSERT INTO intro_issued"); !strings.HasPrefix(got, fmt.Sprintf("[[user-1 ios-a %d intro 20", day)) {
		t.Fatalf("twenty for the caller today: %s", got)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO intro_keys"); !strings.Contains(got, base64.StdEncoding.EncodeToString(append([]byte{0x77}, make([]byte, 31)...))) {
		t.Fatalf("the intro root's public key recorded for the month: %s", got)
	}
}

func TestIssue_theBudgetByTierAndWhatIsLeft(t *testing.T) {
	account("VIP", 20)
	if out := oh.RunMain(t, main, body(202611, blindedList(40, 1))); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a top-up after an upgrade: %s", out)
	}
	account("FREE", 0)
	// MUTATION: the count unchecked — an account takes 60 on the free tier.
	out := oh.RunMain(t, main, body(202611, blindedList(60, 1)))
	if !strings.Contains(out, `"code":"INTRO_COUNT_MISMATCH"`) || !strings.Contains(out, `"expected":20`) || !oh.WroteNothing() || len(derived) != 0 {
		t.Fatalf("the count expected, nothing evaluated: %s", out)
	}
	account("PREMIUM", 60)
	out = oh.RunMain(t, main, body(202611, blindedList(1, 1)))
	if !strings.Contains(out, `"reason":"issued_today"`) || !strings.Contains(out, `"expected":0`) ||
		!strings.Contains(out, `"retry_after":3600`) || len(derived) != 0 {
		t.Fatalf("nothing left today, the wait to midnight UTC: %s", out)
	}
}

func TestIssue_refusals(t *testing.T) {
	account("FREE", 0)
	out := oh.RunMain(t, main, body(202610, blindedList(20, 1)))
	if !strings.Contains(out, `"code":"INTRO_EPOCH_MISMATCH"`) || !strings.Contains(out, `"current":202611`) {
		t.Fatalf("another month: %s", out)
	}
	account("FREE", 0)
	if out := oh.RunMain(t, main, body(202611, blindedList(20, 0))); !strings.Contains(out, `"reason":"blinded_element"`) {
		t.Fatalf("a non-canonical element: %s", out)
	}
	account("FREE", 0)
	if out := oh.RunMain(t, main, body(202611, []string{"AAAA"})); !strings.Contains(out, `"reason":"blinded_element"`) {
		t.Fatalf("an element of another length: %s", out)
	}
	account("FREE", 0)
	if out := oh.RunMain(t, main, body(202611, nil)); !strings.Contains(out, `"reason":"blinded"`) {
		t.Fatalf("no element: %s", out)
	}
	account("FREE", 0)
	delete(oh.Host.Secrets, oh.IntroSeedSecret)
	if out := oh.RunMain(t, main, body(202611, blindedList(20, 1))); !strings.Contains(out, `"reason":"intro_seed_missing"`) ||
		!strings.Contains(out, `"retryable":true`) {
		t.Fatalf("no seed: %s", out)
	}
}

func TestIssue_aRequestSentAgainGetsItsFirstAnswer(t *testing.T) {
	account("FREE", 20)
	first := `{"result":{"key_epoch":202611,"evaluated":["x"],"proof":"p"}}`
	req := request{Purpose: "intro", KeyEpoch: 202611, Blinded: blindedList(20, 1)}
	digest, _ := oh.RequestDigest(req)
	oh.Host.QueryResults[1] = oh.RecordedRow(t, req, true, 0, first)
	out := oh.RunMain(t, main, body(202611, req.Blinded))
	// MUTATION: the record unread — a lost answer is refused issued_today and
	// the day's tokens are gone.
	if !strings.Contains(out, `"evaluated":["x"]`) || !strings.Contains(out, `"deduped":true`) || len(derived) != 0 || digest == "" {
		t.Fatalf("the stored answer: %s", out)
	}
}

// lookupAccount scripts a finished caller that was issued `already` lookup
// tokens today, its only device: no tier is read for a lookup budget.
func lookupAccount(already int) {
	account("FREE", already)
	oh.Host.QueryResults = oh.Host.QueryResults[:2]
}

func TestIssue_lookupTokensUnderTheirOwnKeyBudgetAndCount(t *testing.T) {
	lookupAccount(0)
	out := oh.RunMain(t, main, bodyFor("lookup", 202611, blindedList(25, 1)))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a device's day of twenty-five lookup tokens: %s", out)
	}
	// MUTATION: the intro key used for a lookup token — it would redeem as an intro token.
	if len(derivedFor) != 1 || derivedFor[0] != "lookup" {
		t.Fatalf("the lookup key: %v", derivedFor)
	}
	ops := oh.CommitWith(t, "INSERT INTO intro_issued")
	day := clock / 60000 / 1440
	// MUTATION: the count kept in the intro row — a lookup would spend first contacts.
	if got := oh.ArgsOf(ops, "INSERT INTO intro_issued"); !strings.HasPrefix(got, fmt.Sprintf("[[user-1 ios-a %d lookup 25", day)) {
		t.Fatalf("twenty-five lookup tokens counted apart: %s", got)
	}
	if strings.Contains(oh.SQLOf(ops, "INSERT INTO idempotency_log"), "intro_keys") || oh.SQLOf(ops, "INSERT INTO intro_keys") != "" {
		t.Fatal("a lookup key is not recorded as the month's intro key")
	}
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO idempotency_log"), "lookup") {
		t.Fatalf("the guard judges the lookup count: %s", oh.ArgsOf(ops, "INSERT INTO idempotency_log"))
	}

	// The same twenty-five for every tier, and what is left of the device's day.
	lookupAccount(20)
	// MUTATION: the intro figure (20 / 60) used for a lookup budget.
	out = oh.RunMain(t, main, bodyFor("lookup", 202611, blindedList(20, 1)))
	if !strings.Contains(out, `"code":"INTRO_COUNT_MISMATCH"`) || !strings.Contains(out, `"expected":5`) {
		t.Fatalf("five left of twenty-five: %s", out)
	}
}

// A device link's relay is paid with a LINK token: five a day for
// every tier, its own root, its own row of the day's count.
func TestIssue_linkTokensUnderTheirOwnKeyBudgetAndCount(t *testing.T) {
	lookupAccount(0)
	out := oh.RunMain(t, main, bodyFor("link", 202611, blindedList(5, 1)))
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a day's five link tokens: %s", out)
	}
	// MUTATION: the lookup key used for a link token — it would pay for a lookup.
	if len(derivedFor) != 1 || derivedFor[0] != "link" {
		t.Fatalf("the link key: %v", derivedFor)
	}
	ops := oh.CommitWith(t, "INSERT INTO intro_issued")
	day := clock / 60000 / 1440
	if got := oh.ArgsOf(ops, "INSERT INTO intro_issued"); !strings.HasPrefix(got, fmt.Sprintf("[[user-1 ios-a %d link 5", day)) {
		t.Fatalf("five link tokens counted apart: %s", got)
	}
	if oh.SQLOf(ops, "INSERT INTO intro_keys") != "" {
		t.Fatal("a link key is not recorded as the month's intro key")
	}
	// MUTATION: the lookup figure (25) or the intro figure used for a link budget.
	lookupAccount(3)
	out = oh.RunMain(t, main, bodyFor("link", 202611, blindedList(5, 1)))
	if !strings.Contains(out, `"code":"INTRO_COUNT_MISMATCH"`) || !strings.Contains(out, `"expected":2`) {
		t.Fatalf("two left of five: %s", out)
	}
}

func TestIssue_aPurposeIsRequired(t *testing.T) {
	for _, p := range []string{"", "Intro", "lookups", "Link", "links", "Verify", "verifies", "check"} {
		account("FREE", 0)
		// MUTATION: a default purpose — a lookup client that forgot it spends intro tokens.
		if out := oh.RunMain(t, main, bodyFor(p, 202611, blindedList(20, 1))); !strings.Contains(out, `"reason":"purpose"`) || len(derived) != 0 {
			t.Fatalf("purpose %q: %s", p, out)
		}
	}
}

func TestIssue_vector(t *testing.T) {
	account("FREE", 0)
	oh.RunMain(t, main, body(202611, blindedList(20, 1)))
	ops := oh.CommitWith(t, "INSERT INTO intro_issued", "INSERT INTO intro_keys")
	oh.CheckOpsVector(t, "intro-issue-ops.json", []oh.OpsVectorEntry{
		{Name: "this device today", Kind: "query", SQL: deviceIssuedSQL},
		{Name: "the account today", Kind: "query", SQL: accountIssuedSQL},
		{Name: "standing devices", Kind: "query", SQL: standingDevicesSQL},
		{Name: "guard (per device)", Kind: "term", SQL: perDeviceGuardSQL},
		{Name: "guard (shared)", Kind: "term", SQL: sharedGuardSQL},
		{Name: "count issued", Kind: "exec", SQL: oh.SQLOf(ops, "INSERT INTO intro_issued")},
		{Name: "month's key", Kind: "exec", SQL: oh.SQLOf(ops, "INSERT INTO intro_keys")},
	})
}

// realIssuer is the function's own derivation, kept before the tests stub it.
var realIssuer = deriveIssuer

// MUTATION: the intro root derived for a lookup batch, or the month left out of
// the info — a lookup token would redeem as an intro token, or a month's token
// in another month, and the client's proof check against the pinned root's
// tweaked key fails.
func TestIssue_eachPurposeItsOwnRootAndTheMonthsInfo(t *testing.T) {
	seed := make([]byte, 32)
	for purpose, c := range map[string]struct {
		derive func([]byte) (introvoprf.RootKey, error)
		info   func(uint32) []byte
	}{
		"intro":  {introvoprf.DeriveIntroRoot, introvoprf.IntroInfo},
		"lookup": {introvoprf.DeriveLookupRoot, introvoprf.LookupInfo},
		"link":   {introvoprf.DeriveLinkRoot, introvoprf.LinkInfo},
		// MUTATION: a root or an info of its own for verify — directory-evaluate
		// refuses every check's token (it verifies under the lookup root alone).
		"verify": {introvoprf.DeriveLookupRoot, introvoprf.LookupInfo},
	} {
		got, err := realIssuer(seed, purpose, 202611)
		if err != nil {
			t.Fatal(err)
		}
		want, _ := c.derive(seed)
		if got.publicKey != want.PublicKey || got.keyID != want.KeyID {
			t.Fatalf("%s: not its own root", purpose)
		}
		// Any canonical element stands for a blinded one: the root's own public key.
		blinded := [][]byte{append([]byte{}, want.PublicKey[:]...)}
		ev, _, err := got.evaluate(blinded)
		if err != nil {
			t.Fatal(err)
		}
		wantEv, _, _ := want.BlindEvaluateBatch(blinded, c.info(202611))
		otherMonth, _, _ := want.BlindEvaluateBatch(blinded, c.info(202612))
		if !bytes.Equal(ev[0], wantEv[0]) || bytes.Equal(ev[0], otherMonth[0]) {
			t.Fatalf("%s: not evaluated under the month's info", purpose)
		}
	}
}

// Intro tokens are each DEVICE's day, not a share of the
// account's: a device linked later the same day takes its whole figure, the
// account capped at figure × the device limit.
func TestIssue_aSecondDeviceTheSameDayTakesItsWholeDay(t *testing.T) {
	for _, c := range []struct {
		tier string
		per  int
	}{{"FREE", 20}, {"PREMIUM", 60}, {"VIP", 60}} {
		// The account's other device took its whole day; this one, linked later
		// the same day, has taken nothing.
		devices(c.tier, 0, c.per, 2)
		// MUTATION: the shared rule kept for intro — ceil(budget / 2), capped at
		// the budget: a phone linked after the first drew its day gets 0.
		out := oh.RunMain(t, main, body(202611, blindedList(c.per, 1)))
		if !strings.Contains(out, `"ok":true`) || len(derived) != 1 {
			t.Fatalf("%s: the second device's own %d: %s", c.tier, c.per, out)
		}
		ops := oh.CommitWith(t, "INSERT INTO intro_issued", "INSERT INTO idempotency_log")
		day := clock / 60000 / 1440
		if got := oh.ArgsOf(ops, "INSERT INTO intro_issued"); !strings.HasPrefix(got, fmt.Sprintf("[[user-1 ios-a %d intro %d", day, c.per)) {
			t.Fatalf("%s: counted on this device: %s", c.tier, got)
		}
		// MUTATION: the guard holds the device's bound only — two devices at once
		// both pass on an account total that moved past the cap.
		if got, want := fmt.Sprint(guardArgs(t, ops)), fmt.Sprint([]interface{}{"user-1", "ios-a", day, "intro", c.per, c.per,
			"user-1", day, "intro", c.per, c.per * oh.WireMaxDevicesPerAccount}); got != want {
			t.Fatalf("%s: both bounds guarded: %s, want %s", c.tier, got, want)
		}
	}
	// The standing count changes nothing: five devices, each its whole day.
	devices("FREE", 0, 0, 5)
	if out := oh.RunMain(t, main, body(202611, blindedList(4, 1))); !strings.Contains(out, `"expected":20`) {
		t.Fatalf("not a fifth of the day: %s", out)
	}
}

func TestIssue_aRemovedDevicesIntroTokensCountTowardTheAccountCap(t *testing.T) {
	// FREE: the account's cap is 20 × 5 = 100. Devices linked and removed today
	// took 90 of it; one device stands, and has taken nothing.
	devices("FREE", 0, 90, 1)
	out := oh.RunMain(t, main, body(202611, blindedList(20, 1)))
	// MUTATION: the account's rows unread (or only the standing devices') — a
	// link → Forget → link cycle takes the day again and again.
	if !strings.Contains(out, `"code":"INTRO_COUNT_MISMATCH"`) || !strings.Contains(out, `"reason":"count"`) ||
		!strings.Contains(out, `"expected":10`) || len(derived) != 0 {
		t.Fatalf("ten left of the account's hundred: %s", out)
	}
	// PREMIUM: 60 × 5 = 300.
	devices("PREMIUM", 0, 290, 2)
	if out := oh.RunMain(t, main, body(202611, blindedList(60, 1))); !strings.Contains(out, `"expected":10`) {
		t.Fatalf("ten left of the account's three hundred: %s", out)
	}
}

func TestIssue_aSpentDayIsRefusedNamingWhichBound(t *testing.T) {
	// The account's cap is spent (by devices removed since), this device's own
	// day is not.
	devices("FREE", 0, 20*oh.WireMaxDevicesPerAccount, 1)
	out := oh.RunMain(t, main, body(202611, blindedList(1, 1)))
	// MUTATION: one representation for both — the account's cap said as this
	// device's day, or not said at all.
	if !strings.Contains(out, `"reason":"issued_today"`) || !strings.Contains(out, `"expected":0`) ||
		!strings.Contains(out, `"spent":"account"`) || !strings.Contains(out, `"retry_after":3600`) ||
		len(derived) != 0 || !oh.WroteNothing() {
		t.Fatalf("the account's cap is spent, by name: %s", out)
	}
	// This device's day is spent, the account has more left.
	devices("FREE", 20, 40, 3)
	out = oh.RunMain(t, main, body(202611, blindedList(1, 1)))
	if !strings.Contains(out, `"reason":"issued_today"`) || !strings.Contains(out, `"spent":"device"`) ||
		!strings.Contains(out, `"retry_after":3600`) || len(derived) != 0 {
		t.Fatalf("this device's day is spent, by name: %s", out)
	}
	// Both at once: the account's cap is what holds it.
	devices("PREMIUM", 60, 300, 1)
	if out := oh.RunMain(t, main, body(202611, blindedList(1, 1))); !strings.Contains(out, `"spent":"account"`) {
		t.Fatalf("both spent: the account's cap is named: %s", out)
	}
}

// Link tokens keep the shared rule: five a day for the account.
func TestIssue_linkTokensStayShared(t *testing.T) {
	devices("FREE", 0, 0, 2)
	// MUTATION: link moved to the per-device rule with intro — a 5-device account
	// takes 25 device links a day.
	if out := oh.RunMain(t, main, bodyFor("link", 202611, blindedList(5, 1))); !strings.Contains(out, `"expected":3`) {
		t.Fatalf("half of five, rounded up: %s", out)
	}
	devices("FREE", 0, 5, 1)
	if out := oh.RunMain(t, main, bodyFor("link", 202611, blindedList(1, 1))); !strings.Contains(out, `"spent":"account"`) {
		t.Fatalf("the account's five are spent: %s", out)
	}
	devices("FREE", 3, 3, 2)
	if out := oh.RunMain(t, main, bodyFor("link", 202611, blindedList(1, 1))); !strings.Contains(out, `"spent":"device"`) {
		t.Fatalf("this device's share is spent: %s", out)
	}
}

func TestIssue_aDeviceThatDoesNotStandIsRefused(t *testing.T) {
	devices("FREE", 0, 0, 1)
	oh.Host.BatchResults[1] = oh.RevokedDeviceStanding
	// MUTATION: the device unread — a removed phone keeps drawing the account's tokens.
	if out := oh.RunMain(t, main, body(202611, blindedList(20, 1))); strings.Contains(out, `"ok":true`) || len(derived) != 0 {
		t.Fatalf("a removed device takes nothing: %s", out)
	}
}

func TestDeviceShareLeft(t *testing.T) {
	// Shared (link).
	for _, c := range []struct {
		budget, n, mine, all, want int
		spent                      string
	}{
		{20, 1, 0, 0, 20, spentDevice}, {20, 2, 0, 0, 10, spentDevice}, {20, 3, 0, 0, 7, spentDevice},
		{50, 3, 0, 34, 16, spentAccount}, {60, 5, 12, 12, 0, spentDevice}, {20, 1, 0, 10, 10, spentAccount},
		{20, 2, 3, 13, 7, spentDevice}, {5, 1, 0, 5, 0, spentAccount},
	} {
		if got, spent := deviceShareLeft(budgetRule{account: c.budget}, c.n, c.mine, c.all); got != c.want || spent != c.spent {
			t.Errorf("shared %+v: %d %s", c, got, spent)
		}
	}
	// Per device (intro 20/60, lookup 25, verify 30): the standing count changes nothing.
	for _, c := range []struct {
		per, n, mine, all, want int
		spent                   string
	}{
		{20, 2, 0, 20, 20, spentDevice}, {60, 5, 0, 240, 60, spentDevice}, {20, 1, 0, 95, 5, spentAccount},
		{25, 1, 0, 0, 25, spentDevice}, {25, 3, 0, 50, 25, spentDevice}, {30, 5, 0, 120, 30, spentDevice},
		{30, 2, 10, 140, 10, spentAccount}, {30, 2, 30, 150, 0, spentAccount}, {30, 1, 0, 150, 0, spentAccount}, {25, 4, 25, 25, 0, spentDevice},
	} {
		if got, spent := deviceShareLeft(perDeviceRule(c.per), c.n, c.mine, c.all); got != c.want || spent != c.spent {
			t.Errorf("per device %+v: %d %s", c, got, spent)
		}
	}
}

// MUTATION: the intro root as the default of an unknown purpose — a purpose main
// forgot to refuse would be issued intro tokens.
func TestIssue_anUnknownPurposeHasNoRoot(t *testing.T) {
	if _, err := realIssuer(make([]byte, 32), "bogus", 202611); err != errUnknownPurpose {
		t.Fatalf("an unknown purpose: %v", err)
	}
}

// verifyAccount scripts a finished caller on ios-a with `n` standing devices:
// this device took `mine` verify (or lookup) tokens today and the account `all`.
// No tier is read for a per-device budget.
func verifyAccount(mine, all, n int) {
	devices("FREE", mine, all, n)
	oh.Host.QueryResults = oh.Host.QueryResults[:2]
}

// A background handle check pays with a VERIFY token: its own count
// and budget, issued under the LOOKUP root, so a check is a lookup at spend time.
func TestIssue_verifyTokensUnderTheLookupRootWithTheirOwnBudgetAndCount(t *testing.T) {
	verifyAccount(0, 0, 1)
	out := oh.RunMain(t, main, bodyFor("verify", 202611, blindedList(30, 1)))
	var a struct {
		Result struct {
			KeyID string `json:"key_id"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &a); err != nil || !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a device's day of thirty verify tokens: %s", out)
	}
	// The stub's key id names the purpose it was derived for; the real derivation
	// is held to the lookup root by TestIssue_eachPurposeItsOwnRootAndTheMonthsInfo.
	if len(derivedFor) != 1 || derivedFor[0] != "verify" || a.Result.KeyID != "77verify" {
		t.Fatalf("derived for verify: %v %s", derivedFor, out)
	}
	ops := oh.CommitWith(t, "INSERT INTO intro_issued")
	day := clock / 60000 / 1440
	// MUTATION: the verify batch counted in the lookup row — the checks spend the searches again.
	if got := oh.ArgsOf(ops, "INSERT INTO intro_issued"); !strings.HasPrefix(got, fmt.Sprintf("[[user-1 ios-a %d verify 30", day)) {
		t.Fatalf("thirty verify tokens counted apart: %s", got)
	}
	if oh.SQLOf(ops, "INSERT INTO intro_keys") != "" {
		t.Fatal("a verify batch records no month's intro key")
	}
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO idempotency_log"), "verify") {
		t.Fatalf("the guard judges the verify count: %s", oh.ArgsOf(ops, "INSERT INTO idempotency_log"))
	}
	// MUTATION: the lookup figure (25) used for verify.
	verifyAccount(0, 0, 1)
	out = oh.RunMain(t, main, bodyFor("verify", 202611, blindedList(25, 1)))
	if !strings.Contains(out, `"reason":"count"`) || !strings.Contains(out, `"expected":30`) {
		t.Fatalf("thirty, not twenty-five: %s", out)
	}
	// A device's second request the same day: nothing left.
	verifyAccount(30, 30, 1)
	out = oh.RunMain(t, main, bodyFor("verify", 202611, blindedList(1, 1)))
	if !strings.Contains(out, `"reason":"issued_today"`) || len(derived) != 0 {
		t.Fatalf("the device's thirty are spent: %s", out)
	}
}

// Lookup and verify are per DEVICE: each device its own figure,
// however many stand; the account capped at figure × the device limit over all
// its rows of the day, removed devices included.
func TestIssue_lookupAndVerifyArePerDeviceWithTheAccountCapped(t *testing.T) {
	for _, c := range []struct {
		purpose string
		per     int
	}{{"lookup", 25}, {"verify", 30}} {
		// Three devices, two already took theirs: the third still takes its whole figure.
		verifyAccount(0, 2*c.per, 3)
		// MUTATION: the shared rule for these two — a 3-device account's phone gets a third of the day.
		out := oh.RunMain(t, main, bodyFor(c.purpose, 202611, blindedList(c.per/3, 1)))
		if !strings.Contains(out, fmt.Sprintf(`"expected":%d`, c.per)) {
			t.Fatalf("%s: each of three devices takes %d: %s", c.purpose, c.per, out)
		}
		verifyAccount(0, 2*c.per, 3)
		if out := oh.RunMain(t, main, bodyFor(c.purpose, 202611, blindedList(c.per, 1))); !strings.Contains(out, `"ok":true`) {
			t.Fatalf("%s: the third device's day: %s", c.purpose, out)
		}
		// The account's cap: devices removed today took 4 × the figure and more; a
		// device standing alone gets only what is left of 5 × the figure.
		accountCap := c.per * oh.WireMaxDevicesPerAccount
		verifyAccount(0, accountCap-10, 1)
		// MUTATION: the account's rows unread — a device removed and added again takes the day once more.
		out = oh.RunMain(t, main, bodyFor(c.purpose, 202611, blindedList(c.per, 1)))
		if !strings.Contains(out, `"expected":10`) {
			t.Fatalf("%s: ten left of the account's %d: %s", c.purpose, accountCap, out)
		}
		verifyAccount(0, accountCap, 1)
		out = oh.RunMain(t, main, bodyFor(c.purpose, 202611, blindedList(1, 1)))
		if !strings.Contains(out, `"reason":"issued_today"`) || len(derived) != 0 {
			t.Fatalf("%s: the account's day is spent: %s", c.purpose, out)
		}
	}
	// link keeps the shared rule.
	verifyAccount(0, 0, 5)
	if out := oh.RunMain(t, main, bodyFor("link", 202611, blindedList(5, 1))); !strings.Contains(out, `"expected":1`) {
		t.Fatalf("link stays shared: %s", out)
	}
}

// A suspended account takes link tokens and nothing that
// reaches someone new.
func TestIssue_aSuspendedAccountTakesLinkTokensOnly(t *testing.T) {
	for _, purpose := range []string{"intro", "lookup", "verify"} {
		account("FREE", 0)
		oh.Host.Suspended = map[string]bool{"user-1": true}
		out := oh.RunMain(t, main, bodyFor(purpose, 202611, blindedList(1, 1)))
		// MUTATION: intro.issue open whole — a suspended account opens doors to strangers.
		if !strings.Contains(out, `"ACCOUNT_SUSPENDED"`) || strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "intro_issued") || len(derived) != 0 {
			t.Fatalf("%s: refused, nothing issued; got %s", purpose, out)
		}
	}
	account("FREE", 0)
	oh.Host.Suspended = map[string]bool{"user-1": true}
	oh.RunMain(t, main, bodyFor("link", 202611, blindedList(1, 1)))
	if len(oh.Host.SuspensionReads) != 0 {
		t.Fatal("a link batch asks nothing of the suspension")
	}
	account("FREE", 0)
	oh.Host.SuspensionReadFails = true
	if out := oh.RunMain(t, main, body(202611, blindedList(1, 1))); !strings.Contains(out, "STORAGE_ERROR") {
		t.Fatalf("a failed read refuses, retryable; got %s", out)
	}
}

// guardArgs is the guard's arguments as the commit's record carries them: the
// eleven of perDeviceGuardSQL after the record's key, op and digest. The test
// fails unless the record holds that guard.
func guardArgs(t *testing.T, ops []oh.TxOp) []interface{} {
	t.Helper()
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO idempotency_log") {
			if !strings.Contains(op.SQL, "("+perDeviceGuardSQL+")") || len(op.Args) < 14 {
				t.Fatalf("the record holds the per-device guard: %s", op.SQL)
			}
			out := append([]interface{}{}, op.Args[3:14]...)
			// JSON numbers come back as float64; the day, n and the bounds are integers.
			for i, a := range out {
				if f, ok := a.(float64); ok {
					out[i] = int64(f)
				}
			}
			return out
		}
	}
	t.Fatal("no record in the commit")
	return nil
}

// issuedTable stands for intro_issued: tokens by (user, device, day, purpose).
type issuedTable map[[4]string]int64

// holds evaluates perDeviceGuardSQL, as the commit's transaction would, on the
// table as it stands when that commit runs: this device's count + n within its
// figure AND the account's count + n within its cap. (The statement itself runs
// on a real SQLite in tests/specs/directory-sql.test.ts.)
func (tb issuedTable) holds(a []interface{}) bool {
	s := func(i int) string { return fmt.Sprint(a[i]) }
	n := func(i int) int64 { return a[i].(int64) }
	var device, account int64
	for k, v := range tb {
		if k[0] == s(0) && k[1] == s(1) && k[2] == s(2) && k[3] == s(3) {
			device += v
		}
		if k[0] == s(6) && k[2] == s(7) && k[3] == s(8) {
			account += v
		}
	}
	return device+n(4) <= n(5) && account+n(9) <= n(10)
}

// apply commits a judged batch the way the transaction does: when its guard
// holds, its count is added to its device's row; it reports whether it was.
func (tb issuedTable) apply(a []interface{}) bool {
	if !tb.holds(a) {
		return false
	}
	tb[[4]string{fmt.Sprint(a[0]), fmt.Sprint(a[1]), fmt.Sprint(a[2]), fmt.Sprint(a[3])}] += a[4].(int64)
	return true
}

// onDevice scripts the caller's session on `id` instead of ios-a.
func onDevice(id string) {
	for i := 0; i < 2 && i < len(oh.Host.BatchResults); i++ {
		oh.Host.BatchResults[i] = strings.ReplaceAll(oh.Host.BatchResults[i], `"ios-a"`, `"`+id+`"`)
	}
}

// judged runs one request of `n` intro tokens for a FREE caller on `device`,
// that read `mine` and `all` before anything below committed, and answers the
// guard its commit carries.
func judged(t *testing.T, device string, mine, all, n int) []interface{} {
	t.Helper()
	devices("FREE", mine, all, 2)
	onDevice(device)
	if out := oh.RunMain(t, main, body(202611, blindedList(n, 1))); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("%s: judged and committed: %s", device, out)
	}
	return guardArgs(t, oh.CommitWith(t, "INSERT INTO intro_issued", "INSERT INTO idempotency_log"))
}

// Two devices refilling at once, both under the account's cap, are both
// issued. Each read the day before the other committed; the commits then run
// one after the other.
func TestIssue_twoDevicesRefillingAtOnceUnderTheCapAreBothIssued(t *testing.T) {
	day := fmt.Sprint(clock / 60000 / 1440)
	tb := issuedTable{{"user-1", "old", day, "intro"}: 40}
	a := judged(t, "ios-a", 0, 40, 20)
	b := judged(t, "pixel", 0, 40, 20)
	// MUTATION: the guard holds the counts read (account total = 40) — the
	// second commit finds 60 and is refused issued_concurrently, though the
	// account is far under its hundred.
	if !tb.apply(a) || !tb.apply(b) {
		t.Fatalf("both devices' days issued: %v %v", a, b)
	}
	if tb[[4]string{"user-1", "ios-a", day, "intro"}] != 20 || tb[[4]string{"user-1", "pixel", day, "intro"}] != 20 {
		t.Fatalf("each its own twenty: %v", tb)
	}
}

// D3, the other half: the relaxed guard still holds both bounds. A real
// overrun is refused, by name.
func TestIssue_theCommitStillHoldsTheCapAndTheDevicesFigure(t *testing.T) {
	day := fmt.Sprint(clock / 60000 / 1440)
	// The account's cap: removed devices took 90 of 100; two devices read 90 and
	// each ask the 10 left. The first commits; the second would pass 100.
	tb := issuedTable{{"user-1", "gone", day, "intro"}: 90}
	a := judged(t, "ios-a", 0, 90, 10)
	b := judged(t, "pixel", 0, 90, 10)
	// MUTATION: the cap left out of the guard's arguments (or the device's figure
	// passed in its place) — the account takes 110 of its 100. The statement's
	// own terms are held on a real SQLite (directory-sql.test.ts).
	if !tb.apply(a) || tb.apply(b) {
		t.Fatalf("the first ten issued, the second refused: %v", tb)
	}
	// This device's figure: one device sends two batches at once (a top-up the
	// same day is another request); both judged on 0 of its 20.
	tb = issuedTable{}
	a = judged(t, "ios-a", 0, 0, 20)
	b = judged(t, "ios-a", 0, 0, 20)
	// MUTATION: the device's term dropped — one phone takes 40 of its 20.
	if !tb.apply(a) || tb.apply(b) {
		t.Fatalf("one device's twenty, once: %v", tb)
	}
	// Exactly at the bounds holds: n is what is left, not one more.
	tb = issuedTable{{"user-1", "ios-a", day, "intro"}: 15, {"user-1", "gone", day, "intro"}: 80}
	if !tb.holds(judged(t, "ios-a", 15, 95, 5)) {
		t.Fatal("five that reach both bounds exactly are issued")
	}
	// A refused commit answers by name: the refusal the record stores.
	devices("FREE", 0, 0, 1)
	oh.RunMain(t, main, body(202611, blindedList(20, 1)))
	if rec := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO idempotency_log"), "INSERT INTO idempotency_log"); !strings.Contains(rec, `"code":"INTRO_COUNT_MISMATCH"`) ||
		!strings.Contains(rec, `"reason":"issued_concurrently"`) {
		t.Fatalf("an overrun is refused issued_concurrently: %s", rec)
	}
}

// Link keeps the shared guard: the exact counts its share was read from.
func TestIssue_linkTokensKeepTheSharedGuard(t *testing.T) {
	devices("FREE", 1, 2, 2)
	if out := oh.RunMain(t, main, bodyFor("link", 202611, blindedList(2, 1))); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("two left of a three share: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	day := clock / 60000 / 1440
	// MUTATION: link moved to the per-device guard.
	if sql := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(sql, "("+sharedGuardSQL+")") || strings.Contains(sql, "<=") {
		t.Fatalf("the shared guard: %s", sql)
	}
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, fmt.Sprintf("user-1 ios-a %d link 1 user-1 %d link 2", day, day)) {
		t.Fatalf("the counts read, held: %s", got)
	}
}
