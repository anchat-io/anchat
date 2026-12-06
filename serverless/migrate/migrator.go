// Versioned migration runner. Reads migrations from an embedded FS,
// determines what's already applied via `schema_migrations`, and applies
// the rest in ascending version order.
//
// Each migration file:
//   - is named NNNN_short_name.sql
//   - starts with `-- @target: <comma-separated targets>` (defaults to
//     server,local if absent)
//   - contains one or more `;`-separated SQL statements
//
// A migration is applied in ONE transaction (oh.DBTransaction, one Raft
// commit) together with its `schema_migrations` row: it is
// applied whole or not at all, and the row that says it ran commits with the
// statements that ran. Nothing is tolerated: the first statement that fails
// rolls the whole migration back and its error is the runner's answer.
package main

import (
	"errors"
	"fmt"
	"io/fs"
	"regexp"
	"sort"
	"strconv"
	"strings"

	oh "anchat/serverless/oramahost"
)

const migrationsRoot = "migrations"

// failure is an error of the runner in two parts: `told`, the
// runner's own words (which migration, which statement, what was rolled back,
// a file the build embeds), which the answer may carry; and `cause`, the
// database's or the host's text, which only the function log may (it can name
// tables, columns and values). Error() joins them, for the log and the tests.
type failure struct {
	told  string
	cause error
}

func (f *failure) Error() string {
	if f.cause == nil {
		return f.told
	}
	return f.told + ": " + f.cause.Error()
}

// holdRefusal is a hold the runner will not follow (ApplyPendingHolding): the
// request's mistake, answered VALIDATION_FAILED, never a database failure.
type holdRefusal struct{ told string }

func (h *holdRefusal) Error() string { return h.told }

// The server migrations the baseline squash retired (db/migrations/README.md,
// "Retired ids"): 0002_baseline_server holds the whole schema through the old
// chain's last server migration, 0337.
const (
	retiredServerFirst = 123
	retiredServerLast  = 337
)

// behindBaseline is a namespace that recorded some of the retired migrations
// 0123-0337 but not 0337: it stopped part-way along the old chain. Applying by
// set difference would count the new baseline as applied and leave it short of
// the schema the functions read, so the runner refuses it by name
// (NAMESPACE_BEHIND_BASELINE) before anything is applied. A fresh namespace
// (nothing recorded) and one that ran the whole chain are not this.
type behindBaseline struct{ told string }

func (b *behindBaseline) Error() string { return b.told }

// stoppedOnRetiredChain is the rule behindBaseline names.
func stoppedOnRetiredChain(applied map[int]struct{}) (int, bool) {
	if _, ok := applied[retiredServerLast]; ok {
		return 0, false
	}
	highest := 0
	for v := range applied {
		if v >= retiredServerFirst && v < retiredServerLast && v > highest {
			highest = v
		}
	}
	return highest, highest > 0
}

// within puts a step's name in front of a failure, keeping the two parts apart.
func within(step string, err error) *failure {
	if f, ok := err.(*failure); ok {
		return &failure{told: step + ": " + f.told, cause: f.cause}
	}
	return &failure{told: step, cause: err}
}

type Migration struct {
	Version  int      `json:"version"`
	Name     string   `json:"name"`
	Filename string   `json:"filename"`
	Targets  []string `json:"targets"`
	SQL      string   `json:"-"`
}

type Migrator struct {
	all                []Migration // already filtered by target
	target             string
	schemaMigrationDDL string
}

func NewMigrator(fsys fs.FS, schemaMigrationDDL, target string) (*Migrator, error) {
	all, err := loadMigrations(fsys, target)
	if err != nil {
		return nil, err
	}
	// Every migration is planned now, so one that cannot be applied the way
	// this runner applies migrations is refused by `status` and in the test
	// run, not found by the first namespace that reaches it.
	for _, mig := range all {
		if _, err := migrationChunks(mig); err != nil {
			return nil, err
		}
	}
	return &Migrator{
		all:                all,
		target:             target,
		schemaMigrationDDL: schemaMigrationDDL,
	}, nil
}

// ApplyPending runs every migration whose version is not yet recorded in
// schema_migrations. Returns the number of migrations applied.
func (m *Migrator) ApplyPending() (int, error) {
	n, _, err := m.ApplyPendingHolding(nil)
	return n, err
}

// ApplyPendingHolding is ApplyPending that leaves the HELD versions pending:
// every other pending migration is applied, in order, and the held ones wait
// for a later run (`pnpm db:migrate:<env> -- --hold 0314,0316`). A deploy
// order whose migrations go out on both sides of the functions says so with
// it: one run applies what the new functions need, the functions are deployed,
// a second run applies what had to wait for them (0314, for one, drops
// columns the running device-register still writes). A version applied after
// a higher one is fine for this runner: it applies whatever is not recorded.
//
// A held version must be one of this build's migrations and still pending: a
// version the build does not know is a typo, and one already applied means
// the order it was held for has already been broken — both are refused before
// anything is applied (a *holdRefusal, the caller's mistake, not the
// database's). Returns how many were applied
// and the names left pending by the hold.
func (m *Migrator) ApplyPendingHolding(hold []int) (int, []string, error) {
	if err := m.ensureSchemaMigrationsTable(); err != nil {
		return 0, nil, err
	}
	applied, err := m.appliedVersions()
	if err != nil {
		return 0, nil, err
	}
	if m.target == "server" {
		if highest, stopped := stoppedOnRetiredChain(applied); stopped {
			return 0, nil, &behindBaseline{fmt.Sprintf(
				"namespace_behind_baseline: this namespace recorded the retired migration %04d but not %04d, the last of the chain the baseline replaces; "+
					"nothing can bring it forward (start from an empty namespace, or reset a development one)", highest, retiredServerLast)}
		}
	}
	held := make(map[int]struct{}, len(hold))
	for _, v := range hold {
		known := false
		for _, mig := range m.all {
			if mig.Version == v {
				known = true
				break
			}
		}
		if !known {
			return 0, nil, &holdRefusal{fmt.Sprintf("held migration %04d is not a %s migration of this build", v, m.target)}
		}
		if _, ok := applied[v]; ok {
			return 0, nil, &holdRefusal{fmt.Sprintf("held migration %04d is already applied: the order it was held for is already past", v)}
		}
		held[v] = struct{}{}
	}

	count := 0
	var heldNames []string
	for _, mig := range m.all {
		if _, ok := applied[mig.Version]; ok {
			continue
		}
		if _, ok := held[mig.Version]; ok {
			heldNames = append(heldNames, fmt.Sprintf("%04d_%s", mig.Version, mig.Name))
			continue
		}
		if err := m.apply(mig); err != nil {
			return count, heldNames, within(fmt.Sprintf("migration %04d_%s", mig.Version, mig.Name), err)
		}
		count++
	}
	return count, heldNames, nil
}

// Status returns ([]applied, []pending) — both sorted by version.
func (m *Migrator) Status() ([]Migration, []Migration, error) {
	if err := m.ensureSchemaMigrationsTable(); err != nil {
		return nil, nil, err
	}
	applied, err := m.appliedVersions()
	if err != nil {
		return nil, nil, err
	}

	var done, pending []Migration
	for _, mig := range m.all {
		if _, ok := applied[mig.Version]; ok {
			done = append(done, mig)
		} else {
			pending = append(pending, mig)
		}
	}
	return done, pending, nil
}

// markerSQL records a migration as applied. A plain INSERT, never INSERT OR
// IGNORE: it commits in the migration's own transaction, so a row that is
// already there (a second runner got there first) fails the commit and rolls
// the migration back, instead of letting two runners both apply it.
const markerSQL = `INSERT INTO schema_migrations (version, name) VALUES (?, ?)`

// A transaction holds at most oh.MaxBatchOps statements and Orama refuses a
// longer one whole. The migration's row is one of them.
const statementsPerTransaction = oh.MaxBatchOps - 1

// createHead matches the start of a CREATE TABLE / INDEX / TRIGGER / VIEW
// statement, leading comments included: group 1 is what precedes the verb,
// group 2 the verb phrase, group 3 an `IF NOT EXISTS` already written.
var createHead = regexp.MustCompile(`(?is)^((?:\s|--[^\n]*\n|/\*.*?\*/)*)(CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW))(\s+IF\s+NOT\s+EXISTS)?(\s)`)

// repeatableCreate is stmt with `IF NOT EXISTS` in it, or false for a
// statement that is not a CREATE of a table, index, trigger or view.
func repeatableCreate(stmt string) (string, bool) {
	m := createHead.FindStringSubmatchIndex(stmt)
	if m == nil {
		return "", false
	}
	if m[6] >= 0 { // IF NOT EXISTS already written
		return stmt, true
	}
	return stmt[:m[5]] + " IF NOT EXISTS" + stmt[m[5]:], true
}

// executableStatements are the statements of a migration file that run: the
// splitter keeps a comment that follows the last `;` as a piece of its own,
// and a comment is not a statement.
func executableStatements(sql string) []string {
	var out []string
	for _, s := range splitStatements(sql) {
		if skipLeadingComments(s) == "" {
			continue
		}
		out = append(out, s)
	}
	return out
}

// migrationChunks are the transactions a migration is applied in, each a list
// of statements; the migration's schema_migrations row is added to the LAST.
//
// A migration that fits one transaction (statementsPerTransaction statements)
// is ONE chunk, its statements exactly as written: applied whole or not at all.
//
// A longer one cannot be one transaction (Orama's limit), so it is applied in
// consecutive transactions, the row committing with the last. Atomicity is
// then replaced by repeatability, and that is allowed only where it is exact:
// every statement must be a CREATE, and each is sent with `IF NOT EXISTS`, so
// the run after a failure part-way repeats the chunks that committed and
// carries on from the one that did not. Anything else in a migration that long
// (an ALTER, a data statement) has no repeatable form and is refused here,
// before any namespace sees it. The two baselines are the migrations this
// applies to: nothing but CREATEs, applied to an empty namespace.
func migrationChunks(mig Migration) ([][]string, error) {
	stmts := executableStatements(mig.SQL)
	if len(stmts) <= statementsPerTransaction {
		return [][]string{stmts}, nil
	}
	repeatable := make([]string, 0, len(stmts))
	for i, s := range stmts {
		r, ok := repeatableCreate(s)
		if !ok {
			return nil, &failure{told: fmt.Sprintf("%04d_%s has %d statements, more than one transaction holds (%d), and statement %d is not a CREATE: "+
				"a migration that long may hold only CREATE statements (it is applied in several transactions, repeatable); split it",
				mig.Version, mig.Name, len(stmts), statementsPerTransaction, i+1)}
		}
		repeatable = append(repeatable, r)
	}
	var chunks [][]string
	for len(repeatable) > 0 {
		n := statementsPerTransaction
		if len(repeatable) < n {
			n = len(repeatable)
		}
		chunks = append(chunks, repeatable[:n])
		repeatable = repeatable[n:]
	}
	return chunks, nil
}

// apply runs one migration: every transaction of migrationChunks, the
// migration's row in the last. A statement that fails rolls its transaction
// back and fails the migration with that statement's error. For a migration of
// one transaction (all of them but a baseline) that means nothing of it was
// applied, and the next run starts it again from its first statement.
func (m *Migrator) apply(mig Migration) error {
	chunks, err := migrationChunks(mig)
	if err != nil {
		return err
	}
	total, done := 0, 0
	for _, c := range chunks {
		total += len(c)
	}
	for ci, chunk := range chunks {
		last := ci == len(chunks)-1
		ops := make([]oh.DBOp, 0, len(chunk)+1)
		for _, s := range chunk {
			// sql-lint: unchecked — the migration files' own statements, which the lint checks by building the schema from those same files.
			ops = append(ops, oh.Exec(s))
		}
		if last {
			ops = append(ops, oh.Exec(markerSQL, mig.Version, mig.Name))
		}
		oh.LogInfo(fmt.Sprintf("[migrate] %04d_%s transaction %d/%d (%d statements)", mig.Version, mig.Name, ci+1, len(chunks), len(chunk)))
		if _, err := oh.DBTransaction(ops); err != nil {
			return transactionFailure(len(chunks), ci, done, total, len(chunk), err)
		}
		done += len(chunk)
	}
	return nil
}

// transactionFailure says which statement of the migration failed, and what
// stands: the whole migration was rolled back when it was one transaction;
// when it was several, only the failing one was.
func transactionFailure(chunks, ci, before, total, inChunk int, err error) error {
	// A type assertion, never errors.As: DBTransaction returns its *DBError
	// unwrapped, and errors.As is poison under TinyGo: it pulls
	// reflectlite's Implements into the binary, after which the first
	// encoding/json decode of ANY struct panics ("AssignableTo with interface")
	// at the field's json.Marshaler check, before the function reads its request.
	// scripts/migrate-wasm-smoke.mjs runs the built wasm to keep it out.
	dbErr, isDBErr := err.(*oh.DBError)
	where := "the transaction"
	if isDBErr && dbErr.Code == oh.DBCodeStatementFailed {
		if dbErr.FailedIndex < inChunk {
			where = fmt.Sprintf("stmt %d/%d", before+dbErr.FailedIndex+1, total)
		} else {
			where = "its schema_migrations row"
		}
	}
	if isDBErr {
		where += " (" + string(dbErr.Code) + ")"
	}
	if chunks == 1 {
		return &failure{told: where + ", rolled back, nothing of the migration was applied", cause: err}
	}
	return &failure{told: fmt.Sprintf("%s, transaction %d/%d rolled back; the %d before it stand and the next run repeats them", where, ci+1, chunks, ci), cause: err}
}

func (m *Migrator) ensureSchemaMigrationsTable() error {
	for _, stmt := range splitStatements(m.schemaMigrationDDL) {
		s := strings.TrimSpace(stmt)
		if s == "" {
			continue
		}
		// sql-lint: unchecked — db/migrations/_meta/schema_migrations.sql, which the lint applies first when it builds the schema.
		if _, err := oh.DBExecuteV2(s, nil); err != nil {
			return within("create schema_migrations", err)
		}
	}
	return nil
}

// AppliedAll reports EVERY row in schema_migrations, including migrations this
// build does not embed.
//
// Status() can only speak about `m.all` — the set compiled into this binary —
// so a migration applied by a DIFFERENT branch is invisible there. That is not
// a reporting nicety: two branches migrate the same database while allocating
// numbers independently, and a test namespace carried 0029, 0031, 0036 and 0038
// from crypto-v2 while this branch still believed the sequence ended at 0028.
// Redeploying migrate from either branch makes the other's rows vanish from
// `applied`, so a caller trying to find out whether a number is free gets an
// answer shaped by whoever deployed last.
//
// The database knows. This asks it.
func (m *Migrator) AppliedAll() ([]string, error) {
	var rows []struct {
		Version int    `json:"version"`
		Name    string `json:"name"`
	}
	if err := oh.DBQueryV2(`SELECT version, name FROM schema_migrations ORDER BY version`, nil, &rows); err != nil {
		return nil, within("read schema_migrations", err)
	}
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, fmt.Sprintf("%04d_%s", r.Version, r.Name))
	}
	return out, nil
}

// appliedVersions reads what the database records as applied. A read that
// failed is an error, never an empty set: an empty set means "nothing applied"
// and would send every migration to be applied again.
func (m *Migrator) appliedVersions() (map[int]struct{}, error) {
	var rows []struct {
		Version int `json:"version"`
	}
	if err := oh.DBQueryV2(`SELECT version FROM schema_migrations`, nil, &rows); err != nil {
		return nil, within("read schema_migrations", err)
	}
	out := make(map[int]struct{}, len(rows))
	for _, r := range rows {
		out[r.Version] = struct{}{}
	}
	return out, nil
}

// =============================================================================
// Loading + parsing
// =============================================================================

func loadMigrations(fsys fs.FS, target string) ([]Migration, error) {
	entries, err := fs.ReadDir(fsys, migrationsRoot)
	if err != nil {
		return nil, within("read the embedded migrations directory", err)
	}

	var out []Migration
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if !strings.HasSuffix(name, ".sql") {
			continue
		}
		version, base, ok := parseFilename(name)
		if !ok {
			return nil, &failure{told: "invalid migration filename: " + name}
		}
		body, err := fs.ReadFile(fsys, migrationsRoot+"/"+name)
		if err != nil {
			return nil, within("read the embedded "+name, err)
		}
		sql := string(body)
		targets := parseTargets(sql)
		if !contains(targets, target) {
			continue
		}
		out = append(out, Migration{
			Version:  version,
			Name:     base,
			Filename: name,
			Targets:  targets,
			SQL:      sql,
		})
	}

	sort.Slice(out, func(i, j int) bool { return out[i].Version < out[j].Version })

	// Catch duplicate version numbers early (rare, but disastrous if missed).
	for i := 1; i < len(out); i++ {
		if out[i].Version == out[i-1].Version {
			return nil, &failure{told: fmt.Sprintf("duplicate migration version %d (%s and %s)",
				out[i].Version, out[i-1].Filename, out[i].Filename)}
		}
	}
	return out, nil
}

func parseFilename(name string) (int, string, bool) {
	// NNNN_short_name.sql
	if len(name) < 9 {
		return 0, "", false
	}
	if name[4] != '_' {
		return 0, "", false
	}
	version, err := strconv.Atoi(name[:4])
	if err != nil {
		return 0, "", false
	}
	rest := name[5:]
	rest = strings.TrimSuffix(rest, ".sql")
	if rest == "" {
		return 0, "", false
	}
	return version, rest, true
}

func parseTargets(sql string) []string {
	for _, line := range strings.Split(sql, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "--") {
			// First non-comment line — stop scanning.
			if line != "" {
				break
			}
			continue
		}
		// Strip leading -- and whitespace.
		body := strings.TrimSpace(strings.TrimPrefix(line, "--"))
		const prefix = "@target:"
		if !strings.HasPrefix(body, prefix) {
			continue
		}
		raw := strings.TrimSpace(strings.TrimPrefix(body, prefix))
		var targets []string
		for _, t := range strings.Split(raw, ",") {
			t = strings.TrimSpace(strings.ToLower(t))
			if t != "" {
				targets = append(targets, t)
			}
		}
		return targets
	}
	return []string{"server", "local"}
}

func contains(haystack []string, needle string) bool {
	for _, h := range haystack {
		if h == needle {
			return true
		}
	}
	return false
}

// splitStatements is a quote-aware splitter on top-level `;`. Strings with
// embedded semicolons (`'a;b'`, `"x;y"`) are preserved intact. SQL line
// comments (`-- ...`) and block comments (`/* ... *​/`) are also opaque —
// `;` and `'` inside them don't affect statement boundaries or quote state.
//
// Without comment handling, an apostrophe inside a `--` comment (e.g.
// "they're") would flip quote-mode and the next `;` (or many) would be
// misparsed, bundling many statements into one. The client-side splitter in
// LocalDb.ts has the matching fix.
//
// A `CREATE TRIGGER` is one statement whose body holds `;` of its own
// (`BEGIN …; …; END`): inside one, a `;` ends the statement only where the text
// before it ends in the word END. A trigger body therefore may not use CASE
// (whose END would close it early) — write the condition in the WHEN clause.
// skipLeadingComments drops the whitespace, `-- …` lines and `/* … */` blocks
// a statement's text starts with.
func skipLeadingComments(s string) string {
	for {
		s = strings.TrimSpace(s)
		switch {
		case strings.HasPrefix(s, "--"):
			nl := strings.IndexByte(s, '\n')
			if nl == -1 {
				return ""
			}
			s = s[nl+1:]
		case strings.HasPrefix(s, "/*"):
			end := strings.Index(s, "*/")
			if end == -1 {
				return ""
			}
			s = s[end+2:]
		default:
			return s
		}
	}
}

func splitStatements(sql string) []string {
	var out []string
	var cur strings.Builder
	inSingle, inDouble := false, false
	inTrigger := func() bool {
		// The comments before a statement are copied into it, so they are read
		// past first: a trigger with a comment above it is still a trigger.
		head := strings.ToUpper(skipLeadingComments(cur.String()))
		head = strings.Join(strings.Fields(head), " ")
		return strings.HasPrefix(head, "CREATE TRIGGER") ||
			strings.HasPrefix(head, "CREATE TEMP TRIGGER") ||
			strings.HasPrefix(head, "CREATE TEMPORARY TRIGGER")
	}
	endsTrigger := func() bool {
		body := strings.ToUpper(strings.TrimSpace(cur.String()))
		if !strings.HasSuffix(body, "END") {
			return false
		}
		before := strings.TrimSuffix(body, "END")
		if before == "" {
			return true
		}
		last := before[len(before)-1]
		return !(last == '_' || (last >= 'A' && last <= 'Z') || (last >= '0' && last <= '9'))
	}

	flush := func() {
		s := strings.TrimSpace(cur.String())
		if s != "" {
			out = append(out, s)
		}
		cur.Reset()
	}

	for i := 0; i < len(sql); i++ {
		ch := sql[i]

		// SQL line comment: copy through end-of-line, no token interpretation.
		if !inSingle && !inDouble && ch == '-' && i+1 < len(sql) && sql[i+1] == '-' {
			nl := strings.IndexByte(sql[i:], '\n')
			end := len(sql)
			if nl != -1 {
				end = i + nl
			}
			cur.WriteString(sql[i:end])
			i = end - 1
			continue
		}

		// SQL block comment.
		if !inSingle && !inDouble && ch == '/' && i+1 < len(sql) && sql[i+1] == '*' {
			close := strings.Index(sql[i+2:], "*/")
			end := len(sql)
			if close != -1 {
				end = i + 2 + close + 2
			}
			cur.WriteString(sql[i:end])
			i = end - 1
			continue
		}

		switch {
		case ch == '\'' && !inDouble:
			// Handle '' escape inside single-quoted strings.
			if inSingle && i+1 < len(sql) && sql[i+1] == '\'' {
				cur.WriteByte(ch)
				cur.WriteByte(ch)
				i++
				continue
			}
			inSingle = !inSingle
			cur.WriteByte(ch)
		case ch == '"' && !inSingle:
			inDouble = !inDouble
			cur.WriteByte(ch)
		case ch == ';' && !inSingle && !inDouble:
			if inTrigger() && !endsTrigger() {
				cur.WriteByte(ch)
				continue
			}
			flush()
		default:
			cur.WriteByte(ch)
		}
	}
	flush()
	return out
}

// errBadResponse is returned when host RPC produces a malformed payload.
var errBadResponse = errors.New("malformed db response")

var _ = errBadResponse // used in future tightening; keep symbol exported

// OwnedTables — every table the server migrations create, in the order they
// are created. The reset drops exactly these (and `schema_migrations`), read
// from the migrations themselves: a hand-kept list goes stale the day a
// migration adds a table, and a reset that misses one leaves its rows behind
// under a schema that says they are gone. Tables the gateway keeps in the same
// database (push devices, function registry) are never in it.
func (m *Migrator) OwnedTables() []string {
	seen := map[string]bool{}
	var out []string
	for _, mig := range m.all {
		for _, stmt := range splitStatements(mig.SQL) {
			name := createdTableName(stmt)
			if name == "" || seen[name] {
				continue
			}
			seen[name] = true
			out = append(out, name)
		}
	}
	return out
}

// createdTableName — the table a `CREATE TABLE [IF NOT EXISTS] name (...)`
// statement creates, or "" for any other statement. Leading comments are
// skipped; the name is returned as written, without quotes.
func createdTableName(stmt string) string {
	lines := strings.Split(stmt, "\n")
	var body []string
	for _, l := range lines {
		t := strings.TrimSpace(l)
		if t == "" || strings.HasPrefix(t, "--") {
			continue
		}
		body = append(body, t)
	}
	fields := strings.Fields(strings.Join(body, " "))
	if len(fields) < 3 || !strings.EqualFold(fields[0], "CREATE") || !strings.EqualFold(fields[1], "TABLE") {
		return ""
	}
	i := 2
	if len(fields) >= 6 && strings.EqualFold(fields[2], "IF") && strings.EqualFold(fields[3], "NOT") &&
		strings.EqualFold(fields[4], "EXISTS") {
		i = 5
	}
	name := fields[i]
	if p := strings.IndexByte(name, '('); p >= 0 {
		name = name[:p]
	}
	return strings.Trim(name, "`\"[]")
}
