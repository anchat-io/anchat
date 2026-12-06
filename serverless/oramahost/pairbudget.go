package oramahost

import "fmt"

// THE PAIR BUDGETS (migration 0202; the ring kind of
// D-3 left with the 1:1 call's server row, migration 0247).
//
// A budget over what a caller spends of SOMEONE ELSE's: one row per spend in
// `pair_budgets`, naming the actor, the target and the part of the target
// (a device and pool, or nothing). A spend is checked against several windows
// at once — the pair's, and the actor's own or the target part's — and
// recorded only when every one of them has a slot. COUNTING AND RECORDING ARE
// ONE STATEMENT (the conditional INSERT below): Orama applies a transaction as
// one Raft entry, so two spends in parallel are applied one after the other and
// the second counts the first. A refusal reads what it takes to get back under
// every window, so `retry_after` is exact, as the lookup budget's is
// (userlookups.go).

// The scopes a window counts over pair_budgets. Each is a constant fragment
// with its own arguments (pairScope.args): the statements are known from the
// code (db:lint:server).
const (
	// The pair: this actor on this target, every part.
	pairScopeSQL = `kind = ? AND actor_user_id = ? AND target_user_id = ?`
	// The target part: anyone on this part of this target.
	targetPartScopeSQL = `kind = ? AND target_user_id = ? AND target_part = ?`
)

const (
	pairBudgetHourMs = int64(60 * 60 * 1000)
	pairBudgetDayMs  = int64(24 * 60 * 60 * 1000)
)

// pairWindow is one limit a spend must fit: `limit` spends inside `windowMs`
// of the scope.
type pairWindow struct {
	scopeSQL string
	args     []interface{}
	limit    int
	windowMs int64
}

// The window counts, one per scope: "fewer than ? spends after ?".
const (
	pairCountSQL       = `(SELECT COUNT(*) FROM pair_budgets WHERE ` + pairScopeSQL + ` AND spent_at > ?) < ?`
	targetPartCountSQL = `(SELECT COUNT(*) FROM pair_budgets WHERE ` + targetPartScopeSQL + ` AND spent_at > ?) < ?`
)

// pairInsertSQL records one spend; a budget's statement adds its windows.
const pairInsertSQL = `INSERT INTO pair_budgets (kind, actor_user_id, target_user_id, target_part, spent_at)
 SELECT ?, ?, ?, ?, ?
  WHERE `

// pairSpend is one spend: who, on whom, on which part, the windows it must fit
// and its statement — a constant, the windows' counts in the windows' order
// (so the statement is known from the code: db:lint:server).
type pairSpend struct {
	kind, actor, target, part string
	sql                       string
	windows                   []pairWindow
}

// spendSQL is the conditional INSERT of `s`, and its arguments.
func (s pairSpend) spendSQL(now int64) (string, []interface{}) {
	args := []interface{}{s.kind, s.actor, s.target, s.part, now}
	for _, w := range s.windows {
		args = append(append(args, w.args...), now-w.windowMs, w.limit)
	}
	return s.sql, args
}

// stampsSQL is the read of one window's spends, oldest first.
func (w pairWindow) stampsSQL() string {
	return `SELECT spent_at FROM pair_budgets WHERE ` + w.scopeSQL + ` AND spent_at > ? ORDER BY spent_at ASC`
}

// pairRefusal is a spend refused: the seconds until every window has a slot
// again (at least 1), and the window that holds it longest — the one the
// refusal is named for.
type pairRefusal struct {
	retryAfter int
	window     int
}

// spend records the spend when every window has a slot (nil), or reports the
// refusal. A host failure is an error and says nothing about the budget.
func (s pairSpend) spend(now int64) (*pairRefusal, error) {
	sql, args := s.spendSQL(now)
	affected, err := DBExecuteV2(sql, args)
	if err != nil {
		return nil, err
	}
	switch affected {
	case 1:
		return nil, nil
	case 0:
	default:
		return nil, &DBError{Op: "pair_budget", Code: DBCodeMalformedEnvelope,
			Message: fmt.Sprintf("a spend recorded %d rows", affected)}
	}
	ops := make([]DBOp, len(s.windows))
	stamps := make([][]struct {
		At int64 `json:"spent_at"`
	}, len(s.windows))
	dests := make([]interface{}, len(s.windows))
	for i, w := range s.windows {
		ops[i] = Query(w.stampsSQL(), append(append([]interface{}{}, w.args...), now-w.windowMs)...)
		dests[i] = &stamps[i]
	}
	if err := DBQueryBatchInto(ops, dests); err != nil {
		return nil, err
	}
	waitMs, bound := int64(0), -1
	for i, w := range s.windows {
		n := len(stamps[i])
		if n < w.limit {
			continue
		}
		// n spends and a limit L: the (n-L+1)th oldest must leave the window.
		if wait := stamps[i][n-w.limit].At + w.windowMs - now; bound < 0 || wait > waitMs {
			waitMs, bound = wait, i
		}
	}
	if bound < 0 {
		// Refused, and no window full when read: the rows that refused it left
		// their window between the two statements. Said as what it is, never
		// "retry now" under a name it was not refused for.
		return nil, &DBError{Op: "pair_budget", Code: DBCodeMalformedEnvelope,
			Message: "a spend was refused and no window was found full"}
	}
	secs := int((waitMs + 999) / 1000)
	if secs < 1 {
		secs = 1
	}
	return &pairRefusal{retryAfter: secs, window: bound}, nil
}

// ackPairSpend answers a spend that cannot go on — a host failure as one, a
// refusal as RATE_LIMITED with the reason of the window that holds it and
// `retry_after` — and reports whether the call may go on.
func ackPairSpend(context string, reasons []string, refusal *pairRefusal, err error) bool {
	if err != nil {
		AckDBError(context, err)
		return false
	}
	if refusal != nil {
		AckReason("RATE_LIMITED", reasons[refusal.window], true,
			map[string]interface{}{"retry_after": refusal.retryAfter})
		return false
	}
	return true
}

// PairBudgetsOfUserOp deletes every pair-budget row that names the account, as
// actor or as target: run in the vanish's commit (a row is a relation between
// two accounts, and nothing of it outlives either).
func PairBudgetsOfUserOp(userID string) DBOp {
	return Exec(`DELETE FROM pair_budgets WHERE actor_user_id = ? OR target_user_id = ?`, userID, userID)
}

// PairBudgetsPruneSQL removes the oldest rows older than the cutoff, `LIMIT ?`
// of them: no window looks back further than a day (idx_pair_budgets_spent).
const PairBudgetsPruneSQL = `DELETE FROM pair_budgets WHERE budget_id IN (
	SELECT budget_id FROM pair_budgets WHERE spent_at < ? ORDER BY spent_at LIMIT ?)`

// PairBudgetsKeepMs is how long a row is kept: the longest window.
const PairBudgetsKeepMs = pairBudgetDayMs
