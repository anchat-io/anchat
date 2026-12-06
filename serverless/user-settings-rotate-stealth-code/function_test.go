//go:build !wasip1

// user-settings.rotate-stealth-code stores the pair code a DEVICE generated, as
// its keyed tag and nothing else: the tag, its event and its record — which holds
// no code — are one commit, and a request found recorded announces nothing and
// is answered as it was. The server never draws a code and never answers one.
//
// RULE FOR THIS FILE: every assertion traces to that contract. The builder's
// own SQL is executed in tests/specs/client-write-sql.test.ts.
package main

import (
	"encoding/json"
	"strings"
	"testing"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

const rotate = `{"user_id":"user-1","nonce":"n-1","base_seq":5,"invite_code":"ABC234"}`

const finished = `[{"user_id":"user-1","is_active":1}]`

// budget: the pair-code budget's commit, which spends one.
const budget = oh.TxAuto

// settingsWrites are the transactions that touch the settings row: every one
// but the budget's.
func settingsWrites() []string {
	var out []string
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "user_settings") {
			out = append(out, tx)
		}
	}
	return out
}

// decoded is the request as its record digests it: the TAG where the code was.
func decoded(t *testing.T, body string) digested {
	t.Helper()
	var r request
	if err := json.Unmarshal([]byte(body), &r); err != nil {
		t.Fatal(err)
	}
	tag, err := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormCode, r.InviteCode)
	if err != nil {
		t.Fatal(err)
	}
	return digested{r.UserID, r.Nonce, r.BaseSeq, tag}
}

func TestRotate_storesAnnouncesAndRecordsTheCodeInOneCommit(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	ack := oh.RunMain(t, main, rotate)

	// MUTATION: the code written apart, before the commit — a failure in
	// between leaves it without its record, and a retry draws a second code
	// and kills the one every device already holds.
	ops := oh.CommitWith(t, "INSERT INTO user_settings", "INSERT INTO events", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.RecordKey("user-settings.rotate-stealth-code", "user-1", "n-1")) {
		t.Fatalf("the record is the caller's own key for this rotation, got %s", got)
	}
	if len(oh.Host.Executes) != 0 {
		t.Fatalf("nothing is written outside the commit; executes were %v", oh.Host.Executes)
	}
	var out struct {
		OK     bool `json:"ok"`
		Result struct {
			Rotated bool   `json:"rotated"`
			Seq     uint64 `json:"server_seq"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(ack), &out); err != nil || !out.OK || !out.Result.Rotated || out.Result.Seq != oh.AutoSeq {
		t.Fatalf("the rotation is answered with the seq its record holds, got %s", ack)
	}
	tag, err := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormCode, "ABC234")
	if err != nil {
		t.Fatal(err)
	}
	// MUTATION: the code stored as sent — a dump reads every pair code.
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO user_settings"), tag) ||
		strings.Contains(oh.ArgsOf(ops, "INSERT INTO user_settings"), "ABC234") {
		t.Fatalf("only the tag is stored: %v", ops)
	}
	// MUTATION: the code (or the answer carrying it) in the idempotency record:
	// the recorded answer holds no code, and neither does the digest of the request.
	for _, where := range []string{"INSERT INTO idempotency_log", "INSERT INTO events"} {
		if got := oh.ArgsOf(ops, where); strings.Contains(got, "ABC234") || strings.Contains(got, `"invite_code":`) {
			t.Fatalf("%s holds the code: %s", where, got)
		}
	}
	if strings.Contains(ack, "ABC234") || strings.Contains(ack, `"invite_code"`) {
		t.Fatalf("the answer carries no code: %s", ack)
	}
	// MUTATION: the old event, `invite_code` in the owner topic's payload.
	if strings.Contains(oh.ArgsOf(ops, "INSERT INTO events"), tag) {
		t.Fatalf("the event carries neither the code nor its tag: %v", oh.ArgsOf(ops, "INSERT INTO events"))
	}
	// MUTATION: the stamp dropped — devices store the code at no seq, and a
	// stale settings copy overwrites it.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO events"), "'$.server_seq'") {
		t.Fatal("the event carries the rotation's own seq as server_seq")
	}
	if !oh.HomeWakeOwed(ops, "user/user-1/settings") {
		t.Fatalf("the commit owes the settings topic its wake; ops were %v", ops)
	}
	// Judged on, and recorded as, the last decision on the
	// settings' invite_code — the same value Invite Only writes.
	// MUTATION: the guard dropped, or the code written whatever it said.
	if bad := oh.DecidedBy(ops, "user-1", "user/user-1/settings", "settings", "", []string{"invite_code"}, 5); bad != "" {
		t.Fatal(bad)
	}
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO user_settings"), "FROM idempotency_log WHERE key = ? AND applied = 1") {
		t.Fatal("the code is written only where the guard held")
	}
}

func TestRotate_withoutABaseSeqIsRefusedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{budget, oh.TxAuto}

	ack := oh.RunMain(t, main, `{"user_id":"user-1","nonce":"n-1","invite_code":"ABC234"}`)

	// MUTATION: an absent base_seq taken as 0.
	if !strings.Contains(ack, "base_seq_required") || len(settingsWrites()) != 0 {
		t.Fatalf("a rotation without base_seq is refused and writes nothing, got %s", ack)
	}
}

func TestRotate_aRequestMadeAlreadyIsAnsweredFromItsRecord(t *testing.T) {
	// The rotation landed and its ack was lost; another rotation (or Invite Only
	// turned off) has replaced the code since. Nothing past the record read is
	// scripted: a read of user_settings would fail.
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, decoded(t, rotate), true, 4, `{"result":{"rotated":true,"server_seq":4}}`),
		oh.NothingOwed}

	ack := oh.RunMain(t, main, rotate)

	// MUTATION: the replay answered from the state as it stands instead of the record.
	if !strings.Contains(ack, `"rotated":true`) || !strings.Contains(ack, `"server_seq":4`) ||
		!strings.Contains(ack, `"deduped":true`) {
		t.Fatalf("a replay is answered with the code and seq it recorded, got %s", ack)
	}
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "user_settings") {
			t.Fatalf("a replay reads no settings; queries %v", oh.Host.Queries)
		}
	}
	if len(oh.Host.TxOps) != 0 || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a replay draws, writes and wakes nothing; tx=%v publishes=%v", oh.Host.TxOps, oh.Host.Publishes)
	}
}

func TestRotate_anotherRequestUnderTheSameKeyIsAConflict(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	other := decoded(t, rotate)
	other.UserID = "user-9"
	oh.Host.QueryResults = []string{finished,
		oh.RecordedRow(t, other, true, 4, `{"result":{"rotated":true,"server_seq":4}}`)}

	ack := oh.RunMain(t, main, rotate)

	// MUTATION: the record's digest not compared with this request's (the
	// builder's answerRecorded) — another request under the nonce is handed
	// the code it recorded.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "request_key_reused") ||
		len(oh.Host.TxOps) != 0 {
		t.Fatalf("a different request under a recorded key is refused; got %s", ack)
	}
}

func TestRotate_aCheckThatFailedIsRetryableAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished} // the record read fails

	ack := oh.RunMain(t, main, rotate)

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused retryably, nothing written; got %s tx=%v", ack, oh.Host.TxOps)
	}
}

func TestRotate_aFailedCommitIsRetryableAndAnnouncesNothing(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	// No transaction answer scripted past the budget's: the commit fails.
	oh.Host.TxResults = []string{budget}

	ack := oh.RunMain(t, main, rotate)

	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, `"retryable":true`) || len(oh.Host.Publishes) != 0 {
		t.Fatalf("a failed commit is refused retryably and announces nothing; got %s publishes=%v", ack, oh.Host.Publishes)
	}
}

func TestRotate_withoutANonceIsRefusedAndWritesNothing(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, `{"user_id":"user-1","invite_code":"ABC234"}`)

	// MUTATION: an empty nonce defaulted (to the user id) — every rotation
	// sent without one shares a record, and the second is answered as the first.
	if !strings.Contains(ack, "request_key_required") || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused before anything is written; got %s tx=%v", ack, oh.Host.TxOps)
	}
}

func TestRotate_anotherAccountsCodeIsRefused(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, `{"user_id":"user-2","nonce":"n-1","invite_code":"ABC234"}`)

	// MUTATION: the user_id == caller check removed — a caller rotates another
	// account's pair code, and is answered it.
	if !strings.Contains(ack, `"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("refused and nothing written; got %s", ack)
	}
}

// The device sends a well-formed code or nothing: the server draws none on its
// behalf, and says by name why it refused.
func TestRotate_aCodeThatIsNoPairCodeIsRefusedByNameAndWritesNothing(t *testing.T) {
	for _, body := range []string{
		`{"user_id":"user-1","nonce":"n-1","base_seq":5}`,
		`{"user_id":"user-1","nonce":"n-1","base_seq":5,"invite_code":""}`,
		`{"user_id":"user-1","nonce":"n-1","base_seq":5,"invite_code":"ABC23"}`,
		`{"user_id":"user-1","nonce":"n-1","base_seq":5,"invite_code":"ABC2345"}`,
		`{"user_id":"user-1","nonce":"n-1","base_seq":5,"invite_code":"ABCI34"}`,
		`{"user_id":"user-1","nonce":"n-1","base_seq":5,"invite_code":"ABCO34"}`,
		`{"user_id":"user-1","nonce":"n-1","base_seq":5,"invite_code":"ABC 34"}`,
	} {
		oh.ResetHost()
		oh.SetTestPepper()
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{finished, oh.NoRecord}
		oh.Host.TxResults = []string{oh.TxAuto}
		ack := oh.RunMain(t, main, body)
		// MUTATION: an absent or malformed code replaced by a drawn one.
		if !strings.Contains(ack, "invite_code_invalid") || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: refused by name, nothing written; got %s", body, ack)
		}
	}
}

// A lower-case code is the same code: it is normalised before it is tagged.
func TestRotate_aLowerCaseCodeIsTheSameCode(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	oh.RunMain(t, main, strings.Replace(rotate, "ABC234", " abc234 ", 1))
	ops := oh.CommitWith(t, "INSERT INTO user_settings")
	tag, _ := introvoprf.DirectoryTagOf(oh.TestPepper(), introvoprf.FormCode, "ABC234")
	// MUTATION: the code tagged as typed.
	if !strings.Contains(oh.ArgsOf(ops, "INSERT INTO user_settings"), tag) {
		t.Fatalf("the upper-cased code's tag is stored: %v", ops)
	}
}

// A code another account holds: the unique index fails the commit, nothing is
// written, no record either, and the answer is a NAMED final CONFLICT — the
// device generates another code and sends again.
func TestRotate_aCodeAnotherAccountHoldsIsAFinalNamedConflict(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{budget, oh.TxAuto}
	oh.RunMain(t, main, rotate)
	committed := len(oh.CommitWith(t, "INSERT INTO user_settings"))
	at := 0
	for i, raw := range oh.Host.TxOps {
		_ = i
		var b struct {
			Ops []oh.TxOp `json:"ops"`
		}
		_ = json.Unmarshal([]byte(raw), &b)
		for j, op := range b.Ops {
			if strings.Contains(op.SQL, "INSERT INTO user_settings") {
				at = j
			}
		}
	}
	if committed == 0 {
		t.Fatal("setup: no commit")
	}

	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	results := make([]map[string]interface{}, at+1)
	for i := range results {
		results[i] = map[string]interface{}{"kind": "exec"}
	}
	results[at] = map[string]interface{}{"kind": "exec", "error": "UNIQUE constraint failed: user_settings.invite_code_tag", "code": "CONSTRAINT_VIOLATION"}
	failed, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": at, "results": results})
	oh.Host.TxResults = []string{budget, string(failed)}
	ack := oh.RunMain(t, main, rotate)

	// MUTATION: the generic CONFLICT `taken` (no name), or a retryable answer that loops the device.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, "invite_code_taken") ||
		!strings.Contains(ack, `"retryable":false`) || strings.Contains(ack, `"ok":true`) {
		t.Fatalf("a taken code is a named, final conflict; got %s", ack)
	}
}

// `invite_code_taken` says whether another account holds a code,
// the secret a pair lookup's token buys. Every code write is charged, so the
// answer cannot be asked for nothing; over the budget nothing is tried.
func TestRotate_m13_overThePairCodeBudgetIsRetryableAndTriesNoCode(t *testing.T) {
	oh.ResetHost()
	oh.SetTestPepper()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{finished, oh.NoRecord}
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":0}]}`}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[]},{"rows":[{"hour_limit":10}]}]}`}

	ack := oh.RunMain(t, main, rotate)

	// MUTATION: the oh.AckPairCodeBudgetSpent call removed — the commit runs,
	// and a taken code is answered for free.
	if !strings.Contains(ack, `"RATE_LIMITED"`) || !strings.Contains(ack, oh.ReasonPairCodeBudget) ||
		!strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("over budget is RATE_LIMITED by name, retryable; got %s", ack)
	}
	if len(settingsWrites()) != 0 {
		t.Fatalf("no code is tried: %v", oh.Host.TxOps)
	}
	if !strings.Contains(strings.Join(oh.Host.TxOps, ""), oh.PairCodeBudgetRowKey("user-1")) {
		t.Fatalf("charged to the caller's own pair-code budget: %v", oh.Host.TxOps)
	}
}
