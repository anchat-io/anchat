//go:build !wasip1

// The budget engine every per-key budget in user_lookups runs on
// (spendBudget, retryAfterFor). Driven here through a budget of the test's own
// (30 an hour, 200 a day, the figures of the deleted `user.lookup`): what is
// sent, what a refusal says and when, and the wait it names.
package oramahost

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	spentTx      = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":1}]}`
	overBudgetTx = `{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`
)

func budgetOps(t *testing.T, i int) []TxOp {
	t.Helper()
	var batch struct {
		Ops []TxOp `json:"ops"`
	}
	if i >= len(Host.TxOps) {
		t.Fatalf("host call %d: only %d made", i, len(Host.TxOps))
	}
	if err := json.Unmarshal([]byte(Host.TxOps[i]), &batch); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return batch.Ops
}

// argsText is a statement's arguments as one line, numbers written whole.
func argsText(op TxOp) string {
	parts := make([]string, len(op.Args))
	for i, a := range op.Args {
		if f, ok := a.(float64); ok {
			parts[i] = fmt.Sprintf("%.0f", f)
		} else {
			parts[i] = fmt.Sprint(a)
		}
	}
	return strings.Join(parts, " ")
}

const (
	testBudgetPerHour = 30
	testBudgetPerDay  = 200
)

// spendTestBudget charges one unit of the test's budget to `key`, as every
// budget of the table calls the engine.
func spendTestBudget(key string) (int, bool, error) {
	now := NowMillis()
	args := []interface{}{key, now, key, now - userLookupHourMs, testBudgetPerHour,
		key, now - userLookupDayMs, testBudgetPerDay}
	return spendBudget(key, userLookupSpendSQL, args, userLookupHourLimitRow,
		[]interface{}{testBudgetPerHour}, testBudgetPerDay, now)
}

func TestSpendBudget_chargesOneInOneCommitWithThePrune(t *testing.T) {
	ResetHost()
	Host.ClockMs = FakeNowMs()
	Host.TxResults = []string{spentTx}

	retry, allowed, err := spendTestBudget("caller")
	if err != nil || !allowed || retry != 0 {
		t.Fatalf("a lookup under budget is spent: retry=%d allowed=%v err=%v", retry, allowed, err)
	}
	if len(Host.TxOps) != 1 {
		t.Fatalf("one commit and nothing else for a lookup under budget: %v", Host.TxOps)
	}
	ops := budgetOps(t, 0)
	if len(ops) != 2 {
		t.Fatalf("prune and spend, in that order: %v", ops)
	}
	// MUTATION: counting in one call and recording in another lets two parallel
	// lookups both take the last slot; they are one statement.
	if !strings.Contains(ops[0].SQL, "DELETE FROM user_lookups") ||
		!strings.Contains(ops[1].SQL, "INSERT INTO user_lookups") ||
		!strings.Contains(ops[1].SQL, "SELECT COUNT(*) FROM user_lookups") {
		t.Fatalf("prune, then one conditional insert that counts: %v", ops)
	}
	// The prune is the caller's own rows older than a day.
	if got := argsText(ops[0]); got != "caller "+fmt.Sprint(FakeNowMs()-86400000) {
		t.Fatalf("prune args: %s", got)
	}
}

func TestSpendBudget_theHourlyFigureIsTheSameForEveryAccount(t *testing.T) {
	ResetHost()
	Host.ClockMs = FakeNowMs()
	Host.TxResults = []string{spentTx}
	if _, _, err := spendTestBudget("caller"); err != nil {
		t.Fatal(err)
	}
	op := budgetOps(t, 0)[1]
	// MUTATION: an age term back (a subselect of `users`, a cutoff, a second figure).
	if strings.Contains(op.SQL, "users") || strings.Contains(op.SQL, "CASE") {
		t.Fatalf("the budget reads no account: %s", op.SQL)
	}
	// caller, now, caller, an hour ago, 30, caller, a day ago, 200.
	want := fmt.Sprintf("caller %d caller %d 30 caller %d 200",
		FakeNowMs(), FakeNowMs()-3600000, FakeNowMs()-86400000)
	if got := argsText(op); got != want {
		t.Fatalf("args:\n got %s\nwant %s", got, want)
	}
}

func TestSpendBudget_overBudgetRecordsNothingAndNamesTheWait(t *testing.T) {
	ResetHost()
	Host.ClockMs = FakeNowMs()
	now := FakeNowMs()
	Host.TxResults = []string{overBudgetTx}
	// 30 lookups inside the hour, the oldest 10 minutes ago.
	var stamps []map[string]interface{}
	for i := 0; i < 30; i++ {
		stamps = append(stamps, map[string]interface{}{"looked_up_at": now - 600000 + int64(i)*1000})
	}
	Host.BatchResults = []string{BatchOf(stamps, []map[string]interface{}{{"hour_limit": 30}})}

	retry, allowed, err := spendTestBudget("caller")
	if err != nil || allowed {
		t.Fatalf("over budget: allowed=%v err=%v", allowed, err)
	}
	// The oldest leaves the hour in 50 minutes.
	if retry != 3000 {
		t.Fatalf("retry_after = %d, want 3000", retry)
	}
	// Nothing was recorded for the refusal: the only writes are the commit that
	// found no slot, and the reads after it.
	reads := budgetOps(t, 1)
	if len(reads) != 2 || strings.Contains(strings.ToUpper(reads[0].SQL), "INSERT") ||
		strings.Contains(strings.ToUpper(reads[1].SQL), "INSERT") {
		t.Fatalf("a refusal only reads: %v", reads)
	}
}

func TestSpendBudget_aLostAnswerIsNotARefusal(t *testing.T) {
	// MUTATION: reading a short envelope as "0 rows" turns a lost answer into a
	// RATE_LIMITED the caller can never get past.
	for name, tx := range map[string]string{
		"one result":  `{"committed":true,"results":[{"kind":"exec","rows_affected":0}]}`,
		"no results":  `{"committed":true,"results":[]}`,
		"two rows":    `{"committed":true,"results":[{"kind":"exec"},{"kind":"exec","rows_affected":2}]}`,
		"not a tx":    `{"committed":false,"results":[]}`,
		"empty reply": ``,
	} {
		ResetHost()
		Host.ClockMs = FakeNowMs()
		Host.TxResults = []string{tx}
		_, allowed, err := spendTestBudget("caller")
		if err == nil || allowed {
			t.Fatalf("%s: want an error and no lookup, got allowed=%v err=%v", name, allowed, err)
		}
		if len(Host.TxOps) != 1 {
			t.Fatalf("%s: no refusal read after a failure: %v", name, Host.TxOps)
		}
	}
}

func TestSpendBudget_anUnreadableHourlyFigureIsAnError(t *testing.T) {
	for name, limit := range map[string][]map[string]interface{}{
		"none":     {},
		"zero":     {{"hour_limit": 0}},
		"two rows": {{"hour_limit": 5}, {"hour_limit": 30}},
	} {
		ResetHost()
		Host.ClockMs = FakeNowMs()
		Host.TxResults = []string{overBudgetTx}
		Host.BatchResults = []string{BatchOf([]map[string]interface{}{}, limit)}
		if _, allowed, err := spendTestBudget("caller"); err == nil || allowed {
			t.Fatalf("%s: want an error, got allowed=%v err=%v", name, allowed, err)
		}
	}
}

func TestAckSelfRevokeBudgetSpent_overBudgetIsRateLimitedWithRetryAfter(t *testing.T) {
	ResetHost()
	Host.ClockMs = FakeNowMs()
	now := FakeNowMs()
	Host.TxResults = []string{overBudgetTx}
	var stamps []map[string]interface{}
	for i := 0; i < 5; i++ {
		stamps = append(stamps, map[string]interface{}{"looked_up_at": now - 60000 + int64(i)})
	}
	Host.BatchResults = []string{BatchOf(stamps, []map[string]interface{}{{"hour_limit": 5}})}

	out := captureAck(t, func() {
		if AckSelfRevokeBudgetSpent("caller") {
			t.Fatal("over budget goes no further")
		}
	})
	// MUTATION: VALIDATION_FAILED or an empty list makes "too many" look like "no one".
	for _, want := range []string{`"RATE_LIMITED"`, `"reason":"` + ReasonSelfRevokeBudget + `"`,
		`"retry_after":3540`, `"retryable":true`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
}

func TestAckSelfRevokeBudgetSpent_aHostFailureIsNotARefusal(t *testing.T) {
	ResetHost()
	Host.ClockMs = FakeNowMs()
	// Nothing scripted: the host answers nothing.
	out := captureAck(t, func() {
		if AckSelfRevokeBudgetSpent("caller") {
			t.Fatal("a failed charge goes no further")
		}
	})
	if !strings.Contains(out, `"STORAGE_ERROR"`) || strings.Contains(out, "RATE_LIMITED") {
		t.Fatalf("a storage failure, not a budget: %s", out)
	}
}

func TestRetryAfterFor(t *testing.T) {
	const now = int64(1_000_000_000_000)
	const min = int64(60_000)
	const hour = 60 * min
	run := func(n int, from, step int64) []int64 {
		out := make([]int64, n)
		for i := range out {
			out[i] = from + int64(i)*step
		}
		return out
	}
	cases := []struct {
		name   string
		stamps []int64
		limit  int
		want   int
	}{
		{"full hour: the oldest leaves in 50 minutes", run(30, now-10*min, 1000), 30, 3000},
		{"full hour, the oldest nearly gone: rounds up", run(30, now-hour+500, 1000), 30, 1},
		{"a lower limit (five)", run(5, now-20*min, 1000), 5, 40 * 60},
		// More than the limit (a limit lowered by a deploy): the (n-L+1)th oldest
		// must leave, not the first. 7 lookups, limit 5: three leave.
		{"over the limit: the third oldest", []int64{now - 50*min, now - 40*min, now - 30*min, now - 20*min, now - 10*min, now - 5*min, now - 1*min}, 5, 30 * 60},
		// A lookup exactly a full hour old is no longer counted.
		{"exactly an hour old is gone", append([]int64{now - hour}, run(30, now-10*min, 1000)...), 30, 3000},
		// Not over after all (a slot opened between the refusal and the read):
		// never "retry now".
		{"a slot opened meanwhile", run(3, now-10*min, 1000), 30, 1},
		{"no lookups at all", nil, 30, 1},
	}
	for _, c := range cases {
		got := retryAfterFor(c.stamps, now, c.limit, testBudgetPerDay)
		if got != c.want {
			t.Errorf("%s: retryAfterFor = %d, want %d", c.name, got, c.want)
		}
	}

	// The day binds when 200 lookups sit inside it though the hour is clear: the
	// oldest leaves when it is a day old.
	day := make([]int64, testBudgetPerDay)
	for i := range day {
		day[i] = now - 23*hour + int64(i)*1000 // all older than an hour
	}
	if got := retryAfterFor(day, now, 30, testBudgetPerDay); got != 3600 {
		t.Errorf("200 in the day: retryAfterFor = %d, want 3600 (one hour until the oldest is a day old)", got)
	}
	// Both windows full: the longer wait counts, or the caller is refused again.
	both := append(append([]int64{}, run(testBudgetPerDay-30, now-23*hour, 1000)...), run(30, now-10*min, 1000)...)
	if got := retryAfterFor(both, now, 30, testBudgetPerDay); got != 3600 {
		t.Errorf("both windows full: retryAfterFor = %d, want the day's 3600 over the hour's 3000", got)
	}
}

// TestBudget_vectors writes the engine's statements as shared vectors
// (tests/vectors/user-lookups-budget-ops.json), RUN against a real SQLite by
// tests/specs/user-lookups-budget-sql.test.ts: counting and recording in one
// statement, the sliding windows, the prune, the refusal's reads. Regenerate
// after a deliberate change:
// WRITE_USER_LOOKUPS_BUDGET_VECTORS=1 go test -count=1 -run TestBudget_vectors .
func TestBudget_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	batch := func(name string, i int) json.RawMessage {
		t.Helper()
		if len(Host.TxOps) <= i {
			t.Fatalf("%s: want host call %d, got %d", name, i, len(Host.TxOps))
		}
		var b struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(Host.TxOps[i]), &b); err != nil {
			t.Fatalf("%s: decode: %v", name, err)
		}
		return b.Ops
	}
	var got []vector
	ResetHost()
	Host.ClockMs = FakeNowMs()
	Host.TxResults = []string{spentTx}
	if _, _, err := spendTestBudget("caller"); err != nil {
		t.Fatal(err)
	}
	got = append(got, vector{"the budget", batch("the budget", 0)})
	ResetHost()
	Host.ClockMs = FakeNowMs()
	Host.TxResults = []string{overBudgetTx}
	Host.BatchResults = []string{BatchOf([]map[string]interface{}{}, []map[string]interface{}{{"hour_limit": testBudgetPerHour}})}
	if _, _, err := spendTestBudget("caller"); err != nil {
		t.Fatal(err)
	}
	got = append(got, vector{"the refusal reads", batch("the refusal reads", 1)})

	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "user-lookups-budget-ops.json")
	if os.Getenv("WRITE_USER_LOOKUPS_BUDGET_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("a budget statement changed: WRITE_USER_LOOKUPS_BUDGET_VECTORS=1 go test -run TestBudget_vectors .")
	}
}
