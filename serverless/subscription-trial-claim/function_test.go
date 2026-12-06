//go:build !wasip1

// subscription-trial-claim gives the namespace's trial offer, once per account
// that never had a subscription, to an attested session only — one client
// write keyed on the account's trial id.
//
// RULE FOR THIS FILE: every assertion traces to that contract.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// verdict is the gateway's judgement of the caller's attestation.
func verdict(v, reason string) string {
	return `{"mode":"monitor","verdict":"` + v + `","reason":"` + reason + `","message":"judged"}`
}

var admitted = verdict("admitted", "")

const finished = `[{"user_id":"carol","is_active":1}]`

// on7 is the development namespace's offer: on, and not one per device.
const on7 = `[{"enabled":1,"tier":"PREMIUM","days":7,"one_per_device":0}]`

// perDevice7 is the same offer where a device is given one trial (0154).
const perDevice7 = `[{"enabled":1,"tier":"PREMIUM","days":7,"one_per_device":1}]`
const ends = `[{"e":"2026-11-02 10:00:00"}]`

// claiming is carol's claim on an admitted session (unless a test says
// otherwise): the caller, the reads that follow in order, and the commit's
// answer.
func claiming(tx string, queries ...string) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.CallerAttestationVerdict = admitted
	oh.Host.QueryResults = append([]string{finished}, queries...)
	if tx != "" {
		oh.Host.TxResults = []string{tx}
	}
}

func TestClaim_anAttestedNewAccountGetsTheOffer_inOneWrite(t *testing.T) {
	claiming(oh.TxAuto, oh.NoRecord, on7, ends)
	out := oh.RunMain(t, main, `{}`)
	for _, want := range []string{`"ok":true`, `"subscription_id":"sub_trial_carol"`, `"tier":"PREMIUM"`,
		`"source":"TRIAL"`, `"expires_at":"2026-11-02 10:00:00"`, `"days":7`, `"server_seq":9`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	// MUTATION: the event or the record outside the commit — a trial its
	// devices never hear of, or one granted twice.
	ops := oh.CommitWith(t, "INSERT INTO subscriptions", "INSERT INTO events", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got,
		oh.RecordKey("subscription.trial-claim", "carol", "sub_trial_carol")) {
		t.Fatalf("one record per account, keyed on its trial: %s", got)
	}
	// MUTATION: the guard dropped, or the insert not held back by it — an
	// account that paid, or whose trial lapsed, gets another.
	if rec := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(rec, "NOT EXISTS (SELECT 1 FROM subscriptions WHERE user_id = ?)") {
		t.Fatalf("the claim's guard is an account with no subscription, got %s", rec)
	}
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO subscriptions"), "applied = 1") {
		t.Fatal("the trial waits on its guard")
	}
	if !oh.HomeWakeOwed(ops, "user/carol/account") {
		t.Fatalf("the account's devices are owed the wake; ops %v", ops)
	}
	// MUTATION: no announcement, or one not held to the guard (an account refused
	// its trial would tell its contacts a tier changed that did not).
	if !oh.TierChangedOwed(ops, "carol") {
		t.Fatalf("the accounts related to carol are owed user.tier_changed; ops %v", ops)
	}
	for _, op := range ops {
		if strings.Contains(op.SQL, "SELECT ? AS user_id") && !strings.Contains(op.SQL, "applied = 1") {
			t.Fatalf("the announcement waits on the claim's guard: %s", op.SQL)
		}
	}
}

func TestClaim_anAccountThatHadASubscription_isRefused_andNobodyTold(t *testing.T) {
	claiming(oh.TxAutoRefused, oh.NoRecord, on7, ends)
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: the refusal answered as a grant.
	if !strings.Contains(out, `"TRIAL_NOT_OFFERED"`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("want TRIAL_NOT_OFFERED and nobody told, got %s", out)
	}
}

func TestClaim_asecondClaimIsAnsweredTheFirstsAnswer_andWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.CallerAttestationVerdict = admitted
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, struct{}{}, true, 6, `{"result":{"days":7,"server_seq":6,"subscription":{"tier":"PREMIUM"}}}`),
		oh.NothingOwed}
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: no record — another device of the account claims a second
	// trial, or both are told "granted".
	if !strings.Contains(out, `"deduped":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want the first answer, deduped, nothing written; got %s", out)
	}
}

func TestClaim_aSessionThatOwesAnAttestationGetsNothing_andIsToldToAttest(t *testing.T) {
	claiming("", oh.NoRecord, oh.NoRecord)
	oh.Host.CallerAttestationVerdict = verdict("attestation_required", "")
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: no verdict check — every scripted signup gets Premium.
	if !strings.Contains(out, `"TRIAL_NEEDS_ATTESTATION"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want TRIAL_NEEDS_ATTESTATION and nothing written, got %s", out)
	}
}

func TestClaim_anAttestationThePolicyNoLongerAdmits_getsNothing_andIsToldWhich(t *testing.T) {
	for _, c := range []struct{ verdict, reason string }{
		// A signing key removed from the policy since the device attested:
		// MUTATION: reading only that `att` exists — the token still carries it.
		{"attestation_invalid", "signing_cert"},
		{"app_update_required", ""},
	} {
		claiming("", oh.NoRecord, oh.NoRecord)
		oh.Host.CallerAttestationVerdict = verdict(c.verdict, c.reason)
		out := oh.RunMain(t, main, `{}`)
		if !strings.Contains(out, `"TRIAL_NOT_ADMITTED"`) || !strings.Contains(out, `"verdict":"`+c.verdict+`"`) ||
			!strings.Contains(out, `"reason":"`+c.reason+`"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: want TRIAL_NOT_ADMITTED naming it, nothing written; got %s", c.verdict, out)
		}
		// MUTATION: told to attest — the app attests and is refused the same.
		if strings.Contains(out, "TRIAL_NEEDS_ATTESTATION") {
			t.Fatalf("%s: attesting again answers the same, got %s", c.verdict, out)
		}
	}
}

func TestClaim_aVerdictTheGatewayCouldNotGive_isRetryable(t *testing.T) {
	claiming("", oh.NoRecord, oh.NoRecord)
	oh.Host.CallerAttestationVerdict = verdict("unavailable", "")
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: final — a gateway's blip costs the account its trial for the session.
	if !strings.Contains(out, `"SERVICE_UNAVAILABLE"`) || !strings.Contains(out, `"retryable":true`) ||
		len(oh.Host.TxOps) != 0 {
		t.Fatalf("want a retryable SERVICE_UNAVAILABLE, got %s", out)
	}
}

func TestClaim_aNamespaceThatAttestsNothing_givesNoTrial(t *testing.T) {
	claiming("", oh.NoRecord, oh.NoRecord)
	oh.Host.CallerAttestationVerdict = `{"mode":"off","verdict":"not_configured","reason":"","message":"off"}`
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: taken for admitted — with attestation off, a script is the genuine app.
	if !strings.Contains(out, `"NAMESPACE_MISCONFIGURED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want NAMESPACE_MISCONFIGURED, got %s", out)
	}
}

func TestClaim_aVerdictTheHostAnswersUnreadably_isAnError_notAVerdict(t *testing.T) {
	for _, raw := range []string{"", `{"verdict":`, verdict("admitted_maybe", "")} {
		claiming("", oh.NoRecord, oh.NoRecord)
		oh.Host.CallerAttestationVerdict = raw
		out := oh.RunMain(t, main, `{}`)
		// MUTATION: an unknown verdict let through — whatever the gateway adds
		// next is a grant here.
		if !strings.Contains(out, `"SERVER_ERROR"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%q: want SERVER_ERROR, got %s", raw, out)
		}
	}
}

func TestClaim_anUnfinishedAccountIsRefused(t *testing.T) {
	claiming("")
	oh.Host.QueryResults = []string{`[{"user_id":"carol","is_active":0}]`}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ACCOUNT_UNFINISHED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want ACCOUNT_UNFINISHED, got %s", out)
	}
}

func TestClaim_theOfferSwitchedOff_isSaid(t *testing.T) {
	claiming("", oh.NoRecord, `[{"enabled":0,"tier":"PREMIUM","days":7,"one_per_device":1}]`)
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: enabled not read — switching the trial off does nothing.
	if !strings.Contains(out, `"TRIAL_OFF"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want TRIAL_OFF, got %s", out)
	}
}

func TestClaim_noOfferRow_isAMisconfiguredNamespace_notOff(t *testing.T) {
	claiming("", oh.NoRecord, `[]`)
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"NAMESPACE_MISCONFIGURED"`) {
		t.Fatalf("want NAMESPACE_MISCONFIGURED, got %s", out)
	}
}

func TestClaim_theOfferIsWhatTheNamespaceHolds(t *testing.T) {
	claiming(oh.TxAuto, oh.NoRecord, `[{"enabled":1,"tier":"VIP","days":30,"one_per_device":0}]`, ends)
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: a tier or length fixed in the code — the setting changes
	// nothing.
	if !strings.Contains(out, `"tier":"VIP"`) || !strings.Contains(out, `"days":30`) {
		t.Fatalf("want VIP for 30 days, got %s", out)
	}
	var asked string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "datetime('now', ?)") {
			asked = q.Args
		}
	}
	if !strings.Contains(asked, "+30 days") {
		t.Fatalf("the trial ends after the offer's days: %s", asked)
	}
}

func TestClaim_aClaimThatLanded_isAnsweredAsItWas_whateverTheVerdictNow(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.CallerAttestationVerdict = verdict("attestation_required", "")
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, struct{}{}, true, 6, `{"result":{"days":7,"server_seq":6,"subscription":{"tier":"PREMIUM"}}}`),
		oh.NothingOwed}
	out := oh.RunMain(t, main, `{}`)
	// MUTATION: the verdict before the record — a retry of a trial granted is
	// told to attest, and the app attests again for nothing.
	if !strings.Contains(out, `"deduped":true`) {
		t.Fatalf("want the first answer, deduped; got %s", out)
	}
}

// ---- One trial per device (migration 0154) -----------------------

const markA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const bodyA = `{"device_mark":"` + markA + `"}`

// constraintAt is a commit the host rolled back at statement `i` on a key
// another row holds.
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

func TestClaimPerDevice_theMarkIsClaimedInTheGrantsOwnCommit_beforeTheGrant(t *testing.T) {
	claiming(oh.TxAuto, oh.NoRecord, perDevice7, `[]`, ends)
	out := oh.RunMain(t, main, bodyA)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"tier":"PREMIUM"`) {
		t.Fatalf("want the grant, got %s", out)
	}
	// MUTATION: the mark claimed outside the commit, or not at all — a second
	// account on this phone is given a second trial.
	ops := oh.CommitWith(t, "INSERT INTO trial_devices", "INSERT INTO subscriptions", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO trial_devices"); !strings.Contains(got, markA) || !strings.HasSuffix(got, " 1]]") {
		t.Fatalf("the device's insert carries its mark and is on (1): %s", got)
	}
	// MUTATION: not held back by the guard — an account that already had a
	// subscription burns its phone's trial for nothing.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO trial_devices"), "applied = 1") {
		t.Fatal("the mark waits on the write's guard")
	}
	// MUTATION: after the grant — Taken answers change 0, so the mark's
	// constraint would be read as the subscription's.
	if d, s := indexOf(ops, "INSERT INTO trial_devices"), indexOf(ops, "INSERT INTO subscriptions"); d < 0 || d > s {
		t.Fatalf("the mark is the change's first statement (device %d, grant %d)", d, s)
	}
	// MUTATION: the mark stored beside its account — a vanished account leaves
	// a link to its phone.
	if strings.Contains(oh.SQLOf(ops, "INSERT INTO trial_devices"), "user_id") ||
		strings.Contains(oh.ArgsOf(ops, "INSERT INTO trial_devices"), "carol") {
		t.Fatal("the device's row holds no account")
	}
}

func TestClaimPerDevice_aDeviceGivenATrial_isRefusedByName_andNothingIsRecorded(t *testing.T) {
	claiming("", oh.NoRecord, perDevice7, `[{"n":1}]`, oh.NoRecord)
	out := oh.RunMain(t, main, bodyA)
	// MUTATION: no read of the table — every phone gets a trial per account.
	// MUTATION: refused as TRIAL_NOT_OFFERED — "you had a subscription" and
	// "this phone had a trial" are two facts the app tells apart.
	if !strings.Contains(out, `"TRIAL_DEVICE_USED"`) || strings.Contains(out, "TRIAL_NOT_OFFERED") ||
		strings.Contains(out, `"retryable":true`) {
		t.Fatalf("want a final TRIAL_DEVICE_USED, got %s", out)
	}
	// MUTATION: the refusal recorded under the account's key — the account is
	// refused for good, and cannot claim on its next phone.
	if len(oh.Host.TxOps) != 0 {
		t.Fatalf("a refusal for the device records nothing: %v", oh.Host.TxOps)
	}
	var asked string
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM trial_devices") {
			asked = q.Args
		}
	}
	if !strings.Contains(asked, markA) {
		t.Fatalf("the table is read for THIS mark: %q", asked)
	}
}

func TestClaimPerDevice_twoAccountsRacingOnePhone_theLoserIsRefusedByName_notAsTaken(t *testing.T) {
	claiming(oh.TxAuto, oh.NoRecord, perDevice7, `[]`, ends)
	oh.RunMain(t, main, bodyA)
	ops := oh.CommitWith(t, "INSERT INTO trial_devices")
	at := indexOf(ops, "INSERT INTO trial_devices")
	grant := indexOf(ops, "INSERT INTO subscriptions")

	// The device's key broke: the other account landed its mark between the read and the commit.
	claiming(constraintAt(at), oh.NoRecord, perDevice7, `[]`, ends)
	out := oh.RunMain(t, main, bodyA)
	// MUTATION: Taken left out — the loser is answered CONFLICT `taken`, the
	// answer of an id the client chose, which it can do nothing about.
	// MUTATION: Taken answering any change — the grant's own key is read as the phone's.
	if !strings.Contains(out, `"TRIAL_DEVICE_USED"`) || strings.Contains(out, `"taken"`) ||
		strings.Contains(out, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("the race is refused TRIAL_DEVICE_USED and announces nothing; got %s", out)
	}

	// The grant's own key breaking is not the phone's.
	claiming(constraintAt(grant), oh.NoRecord, perDevice7, `[]`, ends)
	out = oh.RunMain(t, main, bodyA)
	if strings.Contains(out, "TRIAL_DEVICE_USED") || !strings.Contains(out, `"CONFLICT"`) {
		t.Fatalf("a constraint of the grant is not the phone's; got %s", out)
	}
}

func TestClaimPerDevice_aMissingOrMalformedMark_isAnErrorOfTheApp_notADevice(t *testing.T) {
	for _, body := range []string{
		`{}`,
		`{"device_mark":""}`,
		`{"device_mark":"abc"}`,
		`{"device_mark":"` + strings.ToUpper(markA) + `"}`,
		`{"device_mark":"` + strings.Repeat("g", 64) + `"}`,
		`{"device_mark":"` + markA + `a"}`,
	} {
		claiming("", oh.NoRecord, perDevice7, oh.NoRecord)
		out := oh.RunMain(t, main, body)
		// MUTATION: any text taken as a mark — one string is every phone, or a
		// script names a new "device" per account.
		if !strings.Contains(out, `"VALIDATION_FAILED"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: want VALIDATION_FAILED and nothing written, got %s", body, out)
		}
		for _, q := range oh.Host.Queries {
			if strings.Contains(q.Query, "FROM trial_devices") {
				t.Fatalf("%s: a mark that is no mark is not looked up", body)
			}
		}
	}
}

func TestClaimPerDeviceOff_theMarkIsNeitherRequiredReadNorWritten(t *testing.T) {
	// The development namespace (one_per_device 0): the claim behaves as it did
	// before 0154, a request with no mark included.
	claiming(oh.TxAuto, oh.NoRecord, on7, ends)
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("want the grant, got %s", out)
	}
	// MUTATION: the table read whatever the setting — dev is blocked on its
	// second account.
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM trial_devices") {
			t.Fatal("the devices are not read when the offer is not one per device")
		}
	}
	// MUTATION: the insert not switched by the setting — dev fills the table
	// and its second account breaks the key.
	ops := oh.CommitWith(t, "INSERT INTO trial_devices", "INSERT INTO subscriptions")
	if got := oh.ArgsOf(ops, "INSERT INTO trial_devices"); !strings.HasSuffix(got, " 0]]") {
		t.Fatalf("the device's insert is off (0): %s", got)
	}
	// MUTATION: the setting's switch in the statement dropped or loosened
	// (`? >= 0`) — whatever the setting, dev writes its marks.
	if sql := oh.SQLOf(ops, "INSERT INTO trial_devices"); !strings.HasSuffix(strings.TrimSpace(sql), "AND ? = 1") {
		t.Fatalf("the insert is switched by the setting: %s", sql)
	}
	// A mark sent anyway is the app's business, not a refusal.
	claiming(oh.TxAuto, oh.NoRecord, on7, ends)
	if out := oh.RunMain(t, main, `{"device_mark":"junk"}`); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a dev namespace ignores the mark, got %s", out)
	}
}

func TestClaimPerDevice_theAccountsSecondDevice_isAnsweredTheFirstsAnswer_whateverItsMark(t *testing.T) {
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-carol"
	oh.Host.CallerAttestationVerdict = admitted
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, struct{}{}, true, 6, `{"result":{"days":7,"server_seq":6,"subscription":{"tier":"PREMIUM"}}}`),
		oh.NothingOwed}
	out := oh.RunMain(t, main, `{"device_mark":"`+strings.Repeat("b", 64)+`"}`)
	// MUTATION: the mark in the request's digest — the account's other phone
	// is answered CONFLICT, not "you have your trial".
	if !strings.Contains(out, `"deduped":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("want the first answer, deduped; got %s", out)
	}
}

func TestClaimPerDevice_anAttestationNotAdmitted_isRefusedBeforeTheMarkIsLookedAt(t *testing.T) {
	claiming("", oh.NoRecord, oh.NoRecord)
	oh.Host.CallerAttestationVerdict = verdict("attestation_invalid", "signing_cert")
	out := oh.RunMain(t, main, bodyA)
	// MUTATION: the mark judged first — a script learns which phones used a
	// trial without being the genuine app.
	if !strings.Contains(out, `"TRIAL_NOT_ADMITTED"`) {
		t.Fatalf("the attestation is judged before the mark; got %s", out)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM trial_devices") {
			t.Fatal("a session not admitted reads nothing of the devices")
		}
	}
}
