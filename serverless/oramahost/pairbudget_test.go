//go:build !wasip1

// The pair budgets (the prekey's; the ring kind is
// gone). The statements are executed on a
// real SQLite by tests/specs/pair-budgets-sql.test.ts (the vectors below); this
// holds what only Go can: which window a refusal is named for, and its wait.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func stampsOf(n int, at int64) []map[string]interface{} {
	rows := make([]map[string]interface{}, n)
	for i := range rows {
		rows[i] = map[string]interface{}{"spent_at": at}
	}
	return rows
}

func TestPairBudget_aSpendWithRoomIsRecordedInOneStatement(t *testing.T) {
	ResetHost()
	Host.ClockMs = FakeNowMs()
	Host.ExecuteResults = []string{`{"rows_affected":1}`}
	refusal, err := prekeySpend("a", "b", "d1", "msg").spend(NowMillis())
	if err != nil || refusal != nil {
		t.Fatalf("spent; got %v %v", refusal, err)
	}
	// MUTATION: a count then an insert — two claims in parallel both take the last slot.
	if len(Host.Executes) != 1 || len(Host.Queries) != 0 || len(Host.TxOps) != 0 {
		t.Fatalf("one conditional INSERT and nothing else; got %v %v %v", Host.Executes, Host.Queries, Host.TxOps)
	}
	if n := strings.Count(Host.Executes[0].Query, "SELECT COUNT(*)"); n != 3 {
		t.Fatalf("the claim counts three windows; got %d", n)
	}
}

func TestPairBudget_aRefusalIsNamedForTheWindowThatHoldsItLongest(t *testing.T) {
	ResetHost()
	now := FakeNowMs()
	Host.ClockMs = now
	Host.ExecuteResults = []string{`{"rows_affected":0}`}
	// The pair's hour holds for 10 minutes; the device pool's for 50.
	Host.BatchResults = []string{BatchOf(
		stampsOf(PrekeyClaimsPerPairHour, now-50*60_000),
		stampsOf(PrekeyClaimsPerPairHour, now-50*60_000),
		stampsOf(PrekeyClaimsPerMsgPoolHour, now-10*60_000),
	)}
	refusal, err := prekeySpend("a", "b", "d1", "msg").spend(now)
	if err != nil || refusal == nil {
		t.Fatalf("refused; got %v %v", refusal, err)
	}
	if prekeyReasons[refusal.window] != ReasonPrekeyTargetBudget || refusal.retryAfter != 50*60 {
		t.Fatalf("the pool's window, 50 minutes; got %s %d", prekeyReasons[refusal.window], refusal.retryAfter)
	}
}

func TestPairBudget_aRefusalWithNoFullWindowIsAnErrorNeverRetryNow(t *testing.T) {
	ResetHost()
	now := FakeNowMs()
	Host.ClockMs = now
	Host.ExecuteResults = []string{`{"rows_affected":0}`}
	Host.BatchResults = []string{BatchOf(NoRows, NoRows, NoRows)}
	if refusal, err := prekeySpend("a", "b", "d1", "msg").spend(now); err == nil || refusal != nil {
		t.Fatalf("an error; got %v %v", refusal, err)
	}
}

func TestPairBudget_theFiguresAreTheReviewedOnes(t *testing.T) {
	// The pool windows: what a full pool may lose in an hour without falling
	// below its low-water mark (prekeyPools.json: msg 100/20, call 30/10).
	if PrekeyClaimsPerMsgPoolHour != 100-PrekeyLowWaterMsg || PrekeyClaimsPerCallPoolHour != 30-PrekeyLowWaterCall {
		t.Fatalf("pool windows are target minus low water; got %d %d", PrekeyClaimsPerMsgPoolHour, PrekeyClaimsPerCallPoolHour)
	}
	if prekeyPoolHourLimit("call") != PrekeyClaimsPerCallPoolHour || prekeyPoolHourLimit("msg") != PrekeyClaimsPerMsgPoolHour {
		t.Fatal("each pool its own figure")
	}
}

// The statement is a constant (so the SQL lint knows it) and the windows are
// bound in order: they must name the same scopes, in the same order.
func TestPairBudget_eachStatementCountsItsWindowsInOrder(t *testing.T) {
	for name, sp := range map[string]pairSpend{"prekey msg": prekeySpend("a", "b", "d", "msg"), "prekey call": prekeySpend("a", "b", "d", "call")} {
		want := pairInsertSQL
		for i, w := range sp.windows {
			if i > 0 {
				want += "\n    AND "
			}
			want += `(SELECT COUNT(*) FROM pair_budgets WHERE ` + w.scopeSQL + ` AND spent_at > ?) < ?`
		}
		// MUTATION: a window added to the list and not to the statement — its
		// arguments bind to the wrong counts.
		if sp.sql != want {
			t.Fatalf("%s: the statement and its windows disagree:\n%s\n---\n%s", name, sp.sql, want)
		}
		if _, args := sp.spendSQL(1); strings.Count(sp.sql, "?") != len(args) {
			t.Fatalf("%s: placeholders and arguments disagree", name)
		}
	}
}

type pairVector struct {
	Name string `json:"name"`
	Op   DBOp   `json:"op"`
}

func spendVector(name string, s pairSpend, now int64) pairVector {
	sql, args := s.spendSQL(now)
	return pairVector{name, Exec(sql, args...)}
}

// WRITE_PAIR_BUDGET_VECTORS=1 go test -run TestPairBudget_vectors .
func TestPairBudget_vectors(t *testing.T) {
	const now = int64(1_790_000_000_000)
	got := []pairVector{
		spendVector("prekey A on T d1 msg", prekeySpend("A", "T", "d1", "msg"), now),
		spendVector("prekey A on T d2 msg", prekeySpend("A", "T", "d2", "msg"), now),
		spendVector("prekey B on T d1 msg", prekeySpend("B", "T", "d1", "msg"), now),
		spendVector("prekey B on T d1 call", prekeySpend("B", "T", "d1", "call"), now),
		{"vanish T", PairBudgetsOfUserOp("T")},
		{"prune", Exec(PairBudgetsPruneSQL, now-PairBudgetsKeepMs, 500)},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "pair-budget-ops.json")
	if os.Getenv("WRITE_PAIR_BUDGET_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the pair budget statements changed: run tests/specs/pair-budgets-sql against the new ones — " +
			"WRITE_PAIR_BUDGET_VECTORS=1 go test -run TestPairBudget_vectors .")
	}
}
