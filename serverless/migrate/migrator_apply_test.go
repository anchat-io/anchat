//go:build !wasip1

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// This module's tests hand the host whole migrations. `pnpm db:lint:server`
// prepares every statement a test hands the host against the schema the same
// migrations build, so a CREATE of a table that is already there would be a
// finding for a reason that is no finding. The migrations are what the lint
// builds its schema from; what they do on an empty database is proved by
// tests/specs/migrate-sql.test.ts, which runs the vectors below.
func TestMain(m *testing.M) {
	if err := os.Unsetenv("ORAMA_SQL_CAPTURE_DIR"); err != nil {
		panic(err)
	}
	os.Exit(m.Run())
}

// txBatch is a transaction as the host receives it.
type txBatch struct {
	Ops []struct {
		Kind string        `json:"kind"`
		SQL  string        `json:"sql"`
		Args []interface{} `json:"args"`
	} `json:"ops"`
}

func sentTransactions(t *testing.T) []txBatch {
	t.Helper()
	out := make([]txBatch, 0, len(oh.Host.TxOps))
	for _, raw := range oh.Host.TxOps {
		var b txBatch
		if err := json.Unmarshal([]byte(raw), &b); err != nil {
			t.Fatal(err)
		}
		out = append(out, b)
	}
	return out
}

func syntheticMigration(version int, name string, statements ...string) Migration {
	return Migration{Version: version, Name: name, Filename: fmt.Sprintf("%04d_%s.sql", version, name),
		Targets: []string{"server"}, SQL: strings.Join(statements, ";\n") + ";\n"}
}

func runnerOf(migs ...Migration) *Migrator {
	return &Migrator{all: migs, target: "server", schemaMigrationDDL: "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL);"}
}

// A statement fails inside a transaction: the host rolls the whole batch back
// and says which op it was.
func rollbackAt(index int, reason string, ops int) string {
	results := make([]map[string]interface{}, 0, index+1)
	for i := 0; i < index; i++ {
		results = append(results, map[string]interface{}{"kind": "exec", "rows_affected": 1})
	}
	results = append(results, map[string]interface{}{"kind": "exec", "error": reason})
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": index, "results": results})
	return string(out)
}

// A migration and its schema_migrations row are ONE transaction. The
// runner used to send each statement alone and the row after them, so a
// failure part-way left a half-applied migration that nothing recorded.
func TestApply_aMigrationAndItsRowAreOneTransaction(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	oh.Host.TxResults = []string{oh.TxAuto}
	r := runnerOf(syntheticMigration(900, "migrate_test_a",
		"CREATE TABLE migrate_test_a (x INTEGER)",
		"CREATE INDEX migrate_test_a_x ON migrate_test_a (x)",
		"INSERT INTO migrate_test_a (x) VALUES (1)"))

	n, err := r.ApplyPending()
	if err != nil || n != 1 {
		t.Fatalf("applied %d, err %v", n, err)
	}
	txs := sentTransactions(t)
	// MUTATION: statements sent one by one — more than one host call, none a transaction.
	if len(txs) != 1 || len(txs[0].Ops) != 4 {
		t.Fatalf("one transaction of 3 statements and the row; got %d transactions: %+v", len(txs), txs)
	}
	row := txs[0].Ops[3]
	// MUTATION: the row sent apart (oh.DBExecute) — it is not in the transaction.
	if row.SQL != markerSQL || len(row.Args) != 2 || row.Args[0].(float64) != 900 || row.Args[1] != "migrate_test_a" {
		t.Fatalf("the last op is the migration's row; got %+v", row)
	}
	if strings.Contains(strings.ToUpper(row.SQL), "OR IGNORE") {
		t.Fatalf("the row is a plain INSERT, so a second runner's commit fails: %s", row.SQL)
	}
	// Nothing went to the host outside the transaction but the tracking table.
	for _, e := range oh.Host.Executes {
		if !strings.Contains(e.Query, "schema_migrations") {
			t.Fatalf("a statement sent outside the transaction: %s", e.Query)
		}
	}
}

// The tolerated-error list is gone. "no such table" used to be
// logged and passed; it now fails the migration, which stays unapplied, and
// the migrations after it are not started.
func TestApply_aFailedStatementFailsTheMigrationAndNothingAfterIt(t *testing.T) {
	for _, reason := range []string{"no such table: nope", "table x already exists", "duplicate column name: c", "no such column: c", "no such index: i"} {
		oh.ResetHost()
		oh.Host.QueryResults = []string{`{"rows":[]}`}
		oh.Host.TxResults = []string{rollbackAt(1, reason, 3)}
		r := runnerOf(
			syntheticMigration(901, "migrate_test_b", "CREATE TABLE migrate_test_b (x INTEGER)", "INSERT INTO migrate_test_nope VALUES (1)", "CREATE INDEX migrate_test_b_x ON migrate_test_b (x)"),
			syntheticMigration(902, "migrate_test_c", "CREATE TABLE migrate_test_c (x INTEGER)"))

		n, err := r.ApplyPending()
		// MUTATION: isToleratedMigrationError back — this error is logged and the run goes on.
		if err == nil || n != 0 {
			t.Fatalf("%s: the migration fails the run; applied %d, err %v", reason, n, err)
		}
		if !strings.Contains(err.Error(), reason) || !strings.Contains(err.Error(), "0901_migrate_test_b") ||
			!strings.Contains(err.Error(), "stmt 2/3") || !strings.Contains(err.Error(), "rolled back") {
			t.Fatalf("%s: the error names the migration, the statement and the rollback; got %v", reason, err)
		}
		if len(oh.Host.TxOps) != 1 {
			t.Fatalf("%s: the second migration was started: %d transactions", reason, len(oh.Host.TxOps))
		}
	}
}

// The applied marker's own failure is an error. It used to go
// through oh.DBExecute, which turns every SQL error into "0 rows".
func TestApply_theRowFailingFailsTheMigration(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	oh.Host.TxResults = []string{rollbackAt(1, "UNIQUE constraint failed: schema_migrations.version", 2)}
	r := runnerOf(syntheticMigration(903, "migrate_test_d", "CREATE TABLE migrate_test_d (x INTEGER)"))

	n, err := r.ApplyPending()
	if err == nil || n != 0 || !strings.Contains(err.Error(), "schema_migrations row") {
		t.Fatalf("a row that cannot be written fails the migration; applied %d, err %v", n, err)
	}
}

// A comment after the last `;` is a piece of the split and not a statement.
func TestApply_aTrailingCommentIsNotSentAsAStatement(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	oh.Host.TxResults = []string{oh.TxAuto}
	m := syntheticMigration(904, "migrate_test_e", "CREATE TABLE migrate_test_e (x INTEGER)")
	m.SQL += "-- the end\n/* and a block */\n"
	if _, err := runnerOf(m).ApplyPending(); err != nil {
		t.Fatal(err)
	}
	txs := sentTransactions(t)
	// MUTATION: executableStatements not filtering — the comment goes to the host as an op.
	if len(txs) != 1 || len(txs[0].Ops) != 2 {
		t.Fatalf("the statement and the row; got %+v", txs)
	}
}

// A migration longer than one transaction holds (the two baselines): CREATEs
// only, in several transactions, the row in the last, each CREATE repeatable.
func TestApply_aMigrationOverTheLimitIsCreatesInSeveralTransactions(t *testing.T) {
	const n = 2*statementsPerTransaction + 7
	stmts := make([]string, 0, n)
	for i := 0; i < n; i++ {
		switch i % 3 {
		case 0:
			stmts = append(stmts, fmt.Sprintf("CREATE TABLE migrate_big_%d (x INTEGER)", i))
		case 1:
			stmts = append(stmts, fmt.Sprintf("-- an index\nCREATE UNIQUE INDEX migrate_big_%d ON migrate_big_%d (x)", i, i-1))
		default:
			stmts = append(stmts, fmt.Sprintf("create trigger if not exists migrate_big_%d after delete on migrate_big_%d begin delete from migrate_big_%d where x = old.x; end", i, i-2, i-2))
		}
	}
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
	if cnt, err := runnerOf(syntheticMigration(905, "migrate_big", stmts...)).ApplyPending(); err != nil || cnt != 1 {
		t.Fatalf("applied %d, err %v", cnt, err)
	}
	txs := sentTransactions(t)
	if len(txs) != 3 {
		t.Fatalf("%d statements in %d transactions", n, len(txs))
	}
	for i, tx := range txs {
		if len(tx.Ops) > oh.MaxBatchOps {
			t.Fatalf("transaction %d holds %d ops, Orama refuses over %d", i, len(tx.Ops), oh.MaxBatchOps)
		}
		hasRow := tx.Ops[len(tx.Ops)-1].SQL == markerSQL
		// MUTATION: the row in the first transaction — a failed later one leaves it applied.
		if hasRow != (i == len(txs)-1) {
			t.Fatalf("the row belongs in the last transaction only; transaction %d has it: %v", i, hasRow)
		}
		for _, op := range tx.Ops {
			if op.SQL != markerSQL && !strings.Contains(strings.ToUpper(op.SQL), "IF NOT EXISTS") {
				t.Fatalf("a statement of a chunked migration must be repeatable: %s", op.SQL)
			}
		}
	}
	// The comment above an index stays above it.
	if !strings.Contains(txs[0].Ops[1].SQL, "CREATE UNIQUE INDEX IF NOT EXISTS migrate_big_1") ||
		!strings.HasPrefix(txs[0].Ops[1].SQL, "-- an index") {
		t.Fatalf("got %q", txs[0].Ops[1].SQL)
	}
}

// A chunked migration whose middle transaction fails: later transactions are
// not sent, so the row is not written, and the error says what stands.
func TestApply_aFailedChunkStopsTheMigrationBeforeItsRow(t *testing.T) {
	stmts := make([]string, 0, 250)
	for i := 0; i < 250; i++ {
		stmts = append(stmts, fmt.Sprintf("CREATE TABLE migrate_big2_%d (x INTEGER)", i))
	}
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	oh.Host.TxResults = []string{oh.TxAuto, rollbackAt(4, "disk I/O error", 99)}
	_, err := runnerOf(syntheticMigration(906, "migrate_big2", stmts...)).ApplyPending()
	if err == nil || !strings.Contains(err.Error(), "stmt 104/250") || !strings.Contains(err.Error(), "transaction 2/3 rolled back") {
		t.Fatalf("got %v", err)
	}
	if len(oh.Host.TxOps) != 2 {
		t.Fatalf("the third transaction (with the row) was sent after the second failed: %d", len(oh.Host.TxOps))
	}
}

// A migration over the limit that holds anything but CREATEs has no repeatable
// form: refused when the runner is built, not by the namespace that reaches it.
func TestMigrationChunks_overTheLimitOnlyCreates(t *testing.T) {
	stmts := make([]string, 0, 120)
	for i := 0; i < 120; i++ {
		stmts = append(stmts, fmt.Sprintf("CREATE TABLE migrate_big3_%d (x INTEGER)", i))
	}
	if _, err := migrationChunks(syntheticMigration(907, "ok", stmts...)); err != nil {
		t.Fatal(err)
	}
	stmts[100] = "ALTER TABLE migrate_big3_1 ADD COLUMN c TEXT"
	_, err := migrationChunks(syntheticMigration(907, "bad", stmts...))
	if err == nil || !strings.Contains(err.Error(), "statement 101 is not a CREATE") {
		t.Fatalf("got %v", err)
	}
	// Exactly the limit is still one transaction, as written.
	chunks, err := migrationChunks(syntheticMigration(908, "fits", stmts[:statementsPerTransaction]...))
	if err != nil || len(chunks) != 1 || chunks[0][0] != stmts[0] {
		t.Fatalf("a migration that fits is one transaction, unchanged; got %d chunks, err %v", len(chunks), err)
	}
	// An ALTER is fine in a migration that fits.
	if _, err := migrationChunks(syntheticMigration(909, "alter", "ALTER TABLE a ADD COLUMN c TEXT")); err != nil {
		t.Fatal(err)
	}
}

func TestRepeatableCreate(t *testing.T) {
	cases := map[string]string{
		"CREATE TABLE a (x)":                                           "CREATE TABLE IF NOT EXISTS a (x)",
		"create unique index i on a (x)":                               "create unique index IF NOT EXISTS i on a (x)",
		"-- c\nCREATE TRIGGER t AFTER DELETE ON a BEGIN SELECT 1; END": "-- c\nCREATE TRIGGER IF NOT EXISTS t AFTER DELETE ON a BEGIN SELECT 1; END",
		"CREATE TABLE IF NOT EXISTS a (x)":                             "CREATE TABLE IF NOT EXISTS a (x)",
		"/* c */ CREATE INDEX\n  i ON a (x)":                           "/* c */ CREATE INDEX IF NOT EXISTS\n  i ON a (x)",
	}
	for in, want := range cases {
		if got, ok := repeatableCreate(in); !ok || got != want {
			t.Errorf("repeatableCreate(%q) = %q, %v; want %q", in, got, ok, want)
		}
	}
	for _, in := range []string{"ALTER TABLE a ADD COLUMN c", "INSERT INTO a VALUES (1)", "CREATE TEMP TABLE a (x)", "DROP TABLE a", ""} {
		if _, ok := repeatableCreate(in); ok {
			t.Errorf("%q has no repeatable form", in)
		}
	}
}

// An absent measurement is never zero: a read of schema_migrations that
// failed is an error, not "nothing applied" (which would apply every
// migration again).
func TestAppliedVersions_aFailedReadIsAnError(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{``} // the host answered nothing
	r := runnerOf(syntheticMigration(910, "migrate_test_f", "CREATE TABLE migrate_test_f (x INTEGER)"))

	n, err := r.ApplyPending()
	// MUTATION: the old `raw == ""` → empty set — the migration is applied again.
	if err == nil || n != 0 || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a read that failed applies nothing; applied %d, err %v, transactions %d", n, err, len(oh.Host.TxOps))
	}
	oh.ResetHost()
	oh.Host.QueryResults = []string{``}
	if _, err := r.AppliedAll(); err == nil {
		t.Fatal("AppliedAll on a failed read is an error")
	}
}

func TestEnsureSchemaMigrationsTable_aFailureIsAnError(t *testing.T) {
	oh.ResetHost()
	oh.Host.ExecuteResults = []string{`{"error":"database is locked"}`}
	r := runnerOf(syntheticMigration(911, "migrate_test_g", "CREATE TABLE migrate_test_g (x INTEGER)"))

	// MUTATION: oh.DBExecute (legacy) for the tracking table — the failure is dropped.
	if _, err := r.ApplyPending(); err == nil || !strings.Contains(err.Error(), "database is locked") {
		t.Fatalf("got %v", err)
	}
	if len(oh.Host.TxOps) != 0 {
		t.Fatal("nothing is applied when the tracking table cannot be made")
	}
}

// Every real server migration is plannable, and the two baselines are the only
// ones that need several transactions.
func TestNewMigrator_everyServerMigrationIsPlannable(t *testing.T) {
	m, err := NewMigrator(migrationsFS, schemaMigrationsDDL, "server")
	if err != nil {
		t.Fatal(err)
	}
	for _, mig := range m.all {
		chunks, err := migrationChunks(mig)
		if err != nil {
			t.Fatal(err)
		}
		if len(chunks) > 1 && mig.Version != 2 {
			t.Errorf("%04d_%s needs %d transactions: split it, or add it to this list on purpose", mig.Version, mig.Name, len(chunks))
		}
	}
}

// A deploy order with migrations on both sides of the functions. The
// held versions stay pending, everything else is applied in order (a higher
// version included), and a second run without the hold applies them.
func TestApplyPendingHolding_leavesTheHeldPendingAndAppliesTheRest(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	r := runnerOf(
		syntheticMigration(910, "migrate_hold_a", "CREATE TABLE migrate_hold_a (x INTEGER)"),
		syntheticMigration(911, "migrate_hold_b", "DELETE FROM migrate_hold_a"),
		syntheticMigration(912, "migrate_hold_c", "CREATE TABLE migrate_hold_c (x INTEGER)"))

	n, held, err := r.ApplyPendingHolding([]int{911})
	if err != nil || n != 2 {
		t.Fatalf("applied %d, err %v", n, err)
	}
	// MUTATION: the hold ignored — 911 is applied with the others.
	if len(held) != 1 || held[0] != "0911_migrate_hold_b" {
		t.Fatalf("911 is held and named; got %v", held)
	}
	txs := sentTransactions(t)
	if len(txs) != 2 || txs[0].Ops[1].Args[0].(float64) != 910 || txs[1].Ops[1].Args[0].(float64) != 912 {
		t.Fatalf("910 then 912 applied, 911 not; got %+v", txs)
	}

	// The second run: 910 and 912 are recorded, 911 lands.
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[{"version":910},{"version":912}]}`}
	oh.Host.TxResults = []string{oh.TxAuto}
	n, held, err = r.ApplyPendingHolding(nil)
	if err != nil || n != 1 || len(held) != 0 {
		t.Fatalf("the second run applies 911 alone; applied %d, held %v, err %v", n, held, err)
	}
	if txs := sentTransactions(t); len(txs) != 1 || txs[0].Ops[1].Args[0].(float64) != 911 {
		t.Fatalf("911 applied; got %+v", txs)
	}
}

// A hold the runner cannot follow is refused before anything is applied: a
// version this build does not know (a typo), or one already applied.
func TestApplyPendingHolding_refusesAnUnknownOrAppliedHold(t *testing.T) {
	cases := []struct {
		hold    int
		applied string
		want    string
	}{
		{999, `{"rows":[]}`, "not a server migration of this build"},
		{920, `{"rows":[{"version":920}]}`, "already applied"},
	}
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.QueryResults = []string{c.applied}
		r := runnerOf(
			syntheticMigration(920, "migrate_hold_d", "CREATE TABLE migrate_hold_d (x INTEGER)"),
			syntheticMigration(921, "migrate_hold_e", "CREATE TABLE migrate_hold_e (x INTEGER)"))
		n, _, err := r.ApplyPendingHolding([]int{c.hold})
		if _, ok := err.(*holdRefusal); !ok || n != 0 || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("hold %d: a holdRefusal naming %q; applied %d, err %v", c.hold, c.want, n, err)
		}
		// MUTATION: validated after applying — 921 went out before the refusal.
		if len(oh.Host.TxOps) != 0 {
			t.Fatalf("hold %d: nothing is applied before the refusal: %d transactions", c.hold, len(oh.Host.TxOps))
		}
	}
}

// The baseline squash: a namespace that stopped part-way along the retired chain
// 0123-0337 is refused by name before anything is applied; a fresh one, one that
// ran the whole chain, and one that recorded the baseline alone are applied as
// ever (set difference).
func TestApplyPendingHolding_refusesANamespaceBehindTheBaseline(t *testing.T) {
	cases := []struct {
		applied string
		refused bool
	}{
		{`{"rows":[{"version":2},{"version":123},{"version":300}]}`, true},
		{`{"rows":[{"version":2},{"version":336}]}`, true},
		{`{"rows":[]}`, false},
		{`{"rows":[{"version":2}]}`, false},
		{`{"rows":[{"version":2},{"version":123},{"version":336},{"version":337}]}`, false},
	}
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.QueryResults = []string{c.applied}
		oh.Host.TxResults = []string{oh.TxAuto}
		r := runnerOf(syntheticMigration(930, "migrate_behind_a", "CREATE TABLE migrate_behind_a (x INTEGER)"))
		n, _, err := r.ApplyPendingHolding(nil)
		if c.refused {
			// MUTATION: no check — 0930 lands on a namespace short of the baseline's schema.
			if _, ok := err.(*behindBaseline); !ok || n != 0 || !strings.Contains(err.Error(), "namespace_behind_baseline") {
				t.Fatalf("%s: a behindBaseline refusal; applied %d, err %v", c.applied, n, err)
			}
			if len(oh.Host.TxOps) != 0 {
				t.Fatalf("%s: nothing is applied before the refusal: %d transactions", c.applied, len(oh.Host.TxOps))
			}
			continue
		}
		if err != nil || n != 1 {
			t.Fatalf("%s: 0930 applied; applied %d, err %v", c.applied, n, err)
		}
	}
}
