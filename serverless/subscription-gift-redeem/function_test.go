//go:build !wasip1

// subscription-gift-redeem grants what a gift code says, once per account, in
// one client write keyed on the account and the
// code's hash. The statements it commits are EXECUTED against a real SQLite by
// tests/specs/gift-redeem-sql.test.ts (vectors_test.go writes them); this file
// holds what the mock host can: the order of the refusals, what is recorded,
// what is charged, and that the code itself goes nowhere.
//
// RULE FOR THIS FILE: every assertion traces to the contract.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const finished = `[{"user_id":"carol","is_active":1}]`

// A code in canonical form: 16 characters of the Crockford alphabet.
const code = "7ZXK0M3Q9R4TV8WH"

const body = `{"code":"` + code + `"}`

const clock = int64(1761213600000)

// row is the gift_codes row the function reads, `ahead` ms of life left.
func row(tier, period string, max, used int, ahead int64, revoked bool) string {
	revokedAt := "null"
	if revoked {
		revokedAt = fmt.Sprint(clock - 1000)
	}
	return fmt.Sprintf(`[{"tier":"%s","period":"%s","max_redemptions":%d,"redeemed_count":%d,"expires_at":%d,"revoked_at":%s}]`,
		tier, period, max, used, clock+ahead, revokedAt)
}

const (
	notRedeemed = `[]`
	redeemedBy  = `[{"n":1}]`
	noActive    = `[]`
)

// redeeming is carol's redemption: the caller, the reads that follow in order
// (the account, the record, then the code, its redemptions, the active row),
// the budget's transaction and the commit's.
func redeeming(txs []string, queries ...string) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = append([]string{finished, oh.NoRecord}, queries...)
	oh.Host.TxResults = txs
}

func committed(ops ...string) []string { return append([]string{oh.TxAuto}, ops...) }

func commitCount() int { return len(oh.Host.TxOps) - 1 } // the budget's transaction is the first

func TestRedeem_aGoodCodeGrantsItsTierAndPeriod_inOneWrite(t *testing.T) {
	redeeming(committed(oh.TxAuto), row("VIP", "6mo", 1, 0, 86400000, false), notRedeemed, noActive)
	out := oh.RunMain(t, main, body)
	for _, want := range []string{`"ok":true`, `"tier":"VIP"`, `"period":"6mo"`, `"days":180`, `"source":"GIFT"`,
		`"subscription_id":"sub_gift_carol_` + hashOf(code)[:32] + `"`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	// MUTATION: the event, the record or the counter outside the commit.
	ops := oh.CommitWith(t, "INSERT INTO gift_redemptions", "UPDATE gift_codes", "INSERT INTO subscriptions", "INSERT INTO events", "INSERT INTO idempotency_log")
	// MUTATION: another key — a second device, or a retry, redeems twice.
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("subscription.gift-redeem", "carol", "gift_carol_"+hashOf(code))) {
		t.Fatalf("one record per account and code: %s", got)
	}
	// MUTATION: the guard dropped, or a change not held back by it.
	rec := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	for _, want := range []string{"revoked_at IS NULL", "expires_at > ?", "redeemed_count < max_redemptions",
		"NOT EXISTS (SELECT 1 FROM gift_redemptions"} {
		if !strings.Contains(rec, want) {
			t.Fatalf("the guard holds %q: %s", want, rec)
		}
	}
	for _, frag := range []string{"INSERT INTO gift_redemptions", "UPDATE gift_codes", "INSERT INTO subscriptions"} {
		if !strings.Contains(oh.SQLOf(ops, frag), "applied = 1") {
			t.Fatalf("%s waits on the guard", frag)
		}
	}
	// MUTATION: the limit left to the guard alone — the statement is the floor.
	if !strings.Contains(oh.SQLOf(ops, "UPDATE gift_codes"), "redeemed_count < max_redemptions") {
		t.Fatal("the counter rises only while a use is left, in the statement itself")
	}
	// MUTATION: a copy of the payment's stacking — the shared expiry expression is the rule.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO subscriptions"), oh.ExtendedExpirySQL) {
		t.Fatal("the row extends an active subscription by the shared expression")
	}
	// MUTATION: the base read from another tier than the code's.
	if got := oh.ArgsOf(ops, "INSERT INTO subscriptions"); !strings.Contains(got, "carol VIP 180") {
		t.Fatalf("the user, the code's tier and the days of the period bound to the expiry: %s", got)
	}
	if !oh.HomeWakeOwed(ops, "user/carol/account") {
		t.Fatalf("the account's devices are owed the wake; ops %v", ops)
	}
	// MUTATION: no announcement — a contact keeps drawing the old badge.
	if !oh.TierChangedOwed(ops, "carol") {
		t.Fatalf("the accounts related to carol are owed user.tier_changed; ops %v", ops)
	}
	for _, op := range ops {
		if strings.Contains(op.SQL, "SELECT ? AS user_id") && !strings.Contains(op.SQL, "applied = 1") {
			t.Fatalf("the announcement waits on the guard: %s", op.SQL)
		}
	}
}

func TestRedeem_theCodeItselfGoesNowhere_onlyItsHash(t *testing.T) {
	redeeming(committed(oh.TxAuto), row("PREMIUM", "1mo", 1, 0, 86400000, false), notRedeemed, noActive)
	oh.RunMain(t, main, body)
	// MUTATION: the plaintext in a statement, a record, a log line or an event.
	everything := strings.Join(oh.Host.TxOps, "\n") + "\n" + strings.Join(oh.Host.Logs, "\n")
	for _, q := range oh.Host.Queries {
		everything += "\n" + q.Query + " " + q.Args
	}
	for _, p := range oh.Host.Publishes {
		everything += "\n" + p.Data
	}
	if strings.Contains(everything, code) {
		t.Fatal("the code reached a statement, a log or a publish")
	}
	if !strings.Contains(everything, hashOf(code)) {
		t.Fatal("the hash is what is looked up")
	}
}

func TestRedeem_eachRefusalIsNamed_andWritesNothing(t *testing.T) {
	cases := []struct {
		name, want string
		queries    []string
	}{
		{"unknown", "GIFT_CODE_UNKNOWN", []string{`[]`}},
		{"revoked", "GIFT_CODE_REVOKED", []string{row("VIP", "1mo", 5, 0, 86400000, true), notRedeemed}},
		{"expired", "GIFT_CODE_EXPIRED", []string{row("VIP", "1mo", 5, 0, -1, false), notRedeemed}},
		{"used up", "GIFT_CODE_EXHAUSTED", []string{row("VIP", "1mo", 1, 1, 86400000, false), notRedeemed}},
		{"already redeemed by this account", "GIFT_CODE_ALREADY_REDEEMED", []string{row("VIP", "1mo", 5, 1, 86400000, false), redeemedBy}},
	}
	for _, c := range cases {
		redeeming(committed(oh.TxAuto), c.queries...)
		out := oh.RunMain(t, main, body)
		// MUTATION: a refusal answered as a grant, or under another name.
		if !strings.Contains(out, `"`+c.want+`"`) || strings.Contains(out, `"retryable":true`) {
			t.Fatalf("%s: want a final %s, got %s", c.name, c.want, out)
		}
		if commitCount() != 0 {
			t.Fatalf("%s: nothing is committed for a refusal given before the commit; got %v", c.name, oh.Host.TxOps)
		}
	}
}

func TestRedeem_theRefusalsAreGivenInTheOrderTheyAreNamed(t *testing.T) {
	// Redeemed already AND used up (a one-use code, redeemed by this account):
	// the account is told it already has it, not that it is gone.
	redeeming(committed(oh.TxAuto), row("VIP", "1mo", 1, 1, 86400000, false), redeemedBy)
	out := oh.RunMain(t, main, body)
	// MUTATION: exhausted checked before already-redeemed.
	if !strings.Contains(out, `"GIFT_CODE_ALREADY_REDEEMED"`) {
		t.Fatalf("want ALREADY_REDEEMED before EXHAUSTED, got %s", out)
	}
	// Revoked AND expired: revoked.
	redeeming(committed(oh.TxAuto), row("VIP", "1mo", 1, 0, -5, true), notRedeemed)
	out = oh.RunMain(t, main, body)
	if !strings.Contains(out, `"GIFT_CODE_REVOKED"`) {
		t.Fatalf("want REVOKED before EXPIRED, got %s", out)
	}
}

func TestRedeem_theCommitsRefusalNamesEveryFact_forTheRaceTheReadsMissed(t *testing.T) {
	redeeming(committed(oh.TxAuto), row("VIP", "6mo", 1, 0, 86400000, false), notRedeemed, noActive)
	oh.RunMain(t, main, body)
	ops := oh.CommitWith(t, "INSERT INTO idempotency_log")
	rec := oh.SQLOf(ops, "INSERT INTO idempotency_log")
	// MUTATION: a fact dropped from the CASE — a lost race is answered as another fact.
	for _, name := range []string{"GIFT_CODE_UNKNOWN", "GIFT_CODE_REVOKED", "GIFT_CODE_EXPIRED",
		"GIFT_CODE_ALREADY_REDEEMED", "GIFT_CODE_EXHAUSTED"} {
		if !strings.Contains(rec, "'"+name+"'") {
			t.Fatalf("the commit's refusal names %s: %s", name, rec)
		}
	}
}

func TestRedeem_anUnknownCodeAndAStackingRefusalAreNotRecorded(t *testing.T) {
	// MUTATION: recorded — a code the operator creates later stays refused for
	// the account that tried it early; a VIP whose time ends stays refused a
	// Premium gift.
	redeeming(committed(oh.TxAuto), `[]`)
	oh.RunMain(t, main, body)
	if strings.Contains(strings.Join(oh.Host.TxOps, ""), "idempotency_log") {
		t.Fatal("an unknown code records nothing")
	}
	redeeming(committed(oh.TxAuto), row("PREMIUM", "1mo", 5, 0, 86400000, false), notRedeemed,
		`[{"tier":"VIP","expires_at":"2099-01-01 00:00:00"}]`)
	out := oh.RunMain(t, main, body)
	if !strings.Contains(out, `"GIFT_WOULD_DOWNGRADE"`) || strings.Contains(strings.Join(oh.Host.TxOps, ""), "idempotency_log") {
		t.Fatalf("a Premium gift on a VIP is refused by name and not recorded; got %s", out)
	}
}

func TestRedeem_aLifetimeTierIsNotExtended(t *testing.T) {
	redeeming(committed(oh.TxAuto), row("VIP", "1yr", 5, 0, 86400000, false), notRedeemed,
		`[{"tier":"VIP","expires_at":null}]`)
	out := oh.RunMain(t, main, body)
	// MUTATION: a lifetime tier given a gift row on top.
	if !strings.Contains(out, `"GIFT_LIFETIME_TIER"`) || commitCount() != 0 {
		t.Fatalf("want GIFT_LIFETIME_TIER and nothing written, got %s", out)
	}
}

func TestRedeem_aVIPGiftOnAnActivePremiumStacks(t *testing.T) {
	redeeming(committed(oh.TxAuto), row("VIP", "1mo", 5, 0, 86400000, false), notRedeemed,
		`[{"tier":"PREMIUM","expires_at":"2099-01-01 00:00:00"}]`)
	out := oh.RunMain(t, main, body)
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("an upgrade stacks, got %s", out)
	}
}

func TestRedeem_aMalformedCodeIsTheAppsBug_notChargedNorLookedUp(t *testing.T) {
	for _, c := range []string{"", "7ZXK-0M3Q-9R4T-V8WH", "7zxk0m3q9r4tv8wh", "7ZXK0M3Q9R4TV8W", "7ZXK0M3Q9R4TV8WHH", "7ZXK0M3Q9R4TV8WI", "7ZXK0M3Q9R4TV8WO", "7ZXK0M3Q9R4TV8WU"} {
		redeeming(committed(oh.TxAuto))
		out := oh.RunMain(t, main, `{"code":"`+c+`"}`)
		// MUTATION: another spelling accepted — a code with two hashes, or a
		// lookup of text the app should have fixed.
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || !strings.Contains(out, "gift_code_malformed") ||
			len(oh.Host.TxOps) != 0 {
			t.Fatalf("%q: want VALIDATION_FAILED gift_code_malformed and no charge, got %s", c, out)
		}
		for _, q := range oh.Host.Queries {
			if strings.Contains(q.Query, "gift_codes") {
				t.Fatalf("%q: a malformed code is never looked up", c)
			}
		}
	}
}

func TestRedeem_aRedemptionMadeAlreadyIsAnsweredAsItWas_costsNoBudget_writesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, struct {
			CodeHash string `json:"code_hash"`
		}{hashOf(code)}, true, 6, `{"result":{"tier":"VIP","period":"6mo","days":180,"server_seq":6}}`),
		oh.NothingOwed}
	out := oh.RunMain(t, main, body)
	// MUTATION: no record — a second device redeems again, or the resend is charged.
	if !strings.Contains(out, `"deduped":true`) || !strings.Contains(out, `"tier":"VIP"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want the first answer, deduped, nothing written or charged; got %s", out)
	}
}

func TestRedeem_pastTheBudgetIsRateLimited_andLooksUpNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = oh.FakeNowMs()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	over := `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`
	oh.Host.TxResults = []string{over}
	var stamps []map[string]interface{}
	for i := 0; i < oh.GiftRedeemAttemptsPerHour; i++ {
		stamps = append(stamps, map[string]interface{}{"looked_up_at": oh.FakeNowMs() - 600000 + int64(i)*1000})
	}
	oh.Host.BatchResults = []string{oh.BatchOf(stamps, []map[string]interface{}{{"hour_limit": oh.GiftRedeemAttemptsPerHour}})}
	out := oh.RunMain(t, main, body)
	// MUTATION: the budget not charged, or charged after the lookup (an oracle).
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, oh.ReasonGiftBudget) ||
		!strings.Contains(out, `"retry_after"`) || !strings.Contains(out, `"retryable":true`) {
		t.Fatalf("over the budget is RATE_LIMITED with retry_after; got %s", out)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "gift_codes") {
			t.Fatal("an account over its budget learns nothing about any code")
		}
	}
}

func TestRedeem_everyAttemptIsChargedToTheAccount_anUnknownCodeToo(t *testing.T) {
	redeeming(committed(oh.TxAuto), `[]`)
	oh.RunMain(t, main, body)
	// MUTATION: only a code that exists is charged — the budget is an oracle.
	if len(oh.Host.TxOps) != 1 || !strings.Contains(oh.Host.TxOps[0], "user_lookups") || !strings.Contains(oh.Host.TxOps[0], "gift:carol") {
		t.Fatalf("an unknown code is charged to gift:carol; got %v", oh.Host.TxOps)
	}
}

func TestRedeem_aRedemptionKeyTakenInTheCommit_isAlreadyRedeemed_anotherKeyIsConflict(t *testing.T) {
	redeeming(committed(oh.TxAuto), row("VIP", "6mo", 1, 0, 86400000, false), notRedeemed, noActive)
	oh.RunMain(t, main, body)
	ops := oh.CommitWith(t, "INSERT INTO gift_redemptions")
	at := indexOf(ops, "INSERT INTO gift_redemptions")
	other := indexOf(ops, "INSERT INTO subscriptions")

	redeeming(append([]string{oh.TxAuto}, constraintAt(at)), row("VIP", "6mo", 1, 0, 86400000, false), notRedeemed, noActive)
	out := oh.RunMain(t, main, body)
	// MUTATION: Taken left out or answering any change.
	if !strings.Contains(out, `"GIFT_CODE_ALREADY_REDEEMED"`) || strings.Contains(out, `"taken"`) {
		t.Fatalf("the redemption's key is this account's earlier redemption; got %s", out)
	}
	redeeming(append([]string{oh.TxAuto}, constraintAt(other)), row("VIP", "6mo", 1, 0, 86400000, false), notRedeemed, noActive)
	out = oh.RunMain(t, main, body)
	if strings.Contains(out, "GIFT_CODE_ALREADY_REDEEMED") || !strings.Contains(out, `"CONFLICT"`) {
		t.Fatalf("a constraint of the subscription row is not a redemption; got %s", out)
	}
}

func TestRedeem_anUnfinishedAccountIsRefused(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.QueryResults = []string{`[{"user_id":"carol","is_active":0}]`}
	out := oh.RunMain(t, main, body)
	if !strings.Contains(out, `"ACCOUNT_UNFINISHED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want ACCOUNT_UNFINISHED, got %s", out)
	}
}

func constraintAt(i int) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "UNIQUE constraint failed", "code": "CONSTRAINT_VIOLATION"}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}

func indexOf(ops []oh.TxOp, fragment string) int {
	for i, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			return i
		}
	}
	return -1
}

func TestCanonicalCode(t *testing.T) {
	for _, c := range []string{code, "0000000000000000", "ZZZZZZZZZZZZZZZZ"} {
		if !canonicalCode(c) {
			t.Fatalf("%s is canonical", c)
		}
	}
	for _, c := range []string{"", "0000", "7ZXK0M3Q9R4TV8W!", "7ZXK0M3Q9R4TV8Wi"} {
		if canonicalCode(c) {
			t.Fatalf("%q is not canonical", c)
		}
	}
}
