// migrate — versioned forward-only schema runner for the AnChat namespace.
//
// All schema lives in `db/migrations/*.sql` at the repo root. The
// `pnpm db:build:server` script copies that directory into
// `serverless/migrate/migrations/` so `//go:embed` can pick it up at
// compile time.
//
// Invoke:
//
//	orama function invoke migrate --data '{}'                         # apply pending
//	orama function invoke migrate --data '{"action":"status"}'        # report applied + pending
//	orama function invoke migrate --data '{"hold":[314,316]}'         # apply pending but those (ApplyPendingHolding)
//
// Idempotent: each migration is recorded in `schema_migrations` once
// applied and skipped on subsequent runs. Forward-only — to undo
// something, write a new migration. A migration and its row commit in one
// transaction (migrator.go), so a failure leaves nothing half-applied.
package main

import (
	"embed"
	"fmt"

	oh "anchat/serverless/oramahost"
)

//go:embed migrations/_meta/schema_migrations.sql
var schemaMigrationsDDL string

//go:embed migrations/*.sql
var migrationsFS embed.FS

type request struct {
	Action string `json:"action"`
	// Hold: versions an apply leaves pending for a later run (a deploy order
	// with migrations on both sides of the functions). Apply only.
	Hold []int `json:"hold"`
}

func main() {
	var req request
	// Tolerate empty stdin (the original `oh.GetEnv("REQUEST_BODY")` path
	// never worked — every other function uses ReadStdin).
	_ = oh.ReadStdin(&req)

	runner, err := NewMigrator(migrationsFS, schemaMigrationsDDL, "server")
	if err != nil {
		ackFailure("MIGRATOR_INIT_FAILED", err, false)
		return
	}

	if len(req.Hold) > 0 && req.Action != "" && req.Action != "apply" {
		oh.AckError("VALIDATION_FAILED", fmt.Sprintf("hold is an apply's; %q takes none", req.Action), false)
		return
	}
	switch req.Action {
	case "status":
		applied, pending, err := runner.Status()
		if err != nil {
			ackFailure("STATUS_FAILED", err, true)
			return
		}
		appliedNames := make([]string, 0, len(applied))
		for _, m := range applied {
			appliedNames = append(appliedNames, fmt.Sprintf("%04d_%s", m.Version, m.Name))
		}
		pendingNames := make([]string, 0, len(pending))
		for _, m := range pending {
			pendingNames = append(pendingNames, fmt.Sprintf("%04d_%s", m.Version, m.Name))
		}
		// Everything the DATABASE has recorded, not only what this build embeds —
		// the two differ whenever another branch has migrated the same database,
		// and a number-collision check that trusts the shorter list is a check
		// that passes exactly when it should not.
		appliedAll, err := runner.AppliedAll()
		if err != nil {
			ackFailure("STATUS_FAILED", err, true)
			return
		}
		oh.AckOk(map[string]interface{}{
			"applied_count": len(applied),
			"pending_count": len(pending),
			"applied":       appliedNames,
			"applied_all":   appliedAll,
			"pending":       pendingNames,
			"target":        "server",
			"timestamp":     oh.NowMillis(),
		})
	case "reset":
		// SECURITY: reset DROPs every table (a full namespace wipe) and must never
		// be reachable by an app-runtime key.
		// The gate is the function's `internal: true`: Orama invokes an internal
		// function for the namespace's admin and for a gateway-started trigger
		// only (canInvokeFn), and migrate has no trigger (serverless/triggers.json,
		// held by deploy:guard). The admin is the namespace's admin key, from the
		// operator's vault; a wallet session is never the admin path
		// any more, so the old admin-wallet check refused the only caller allowed.
		// DEV-ONLY. Drops every table the server migrations create (read from
		// the migrations themselves — `OwnedTables`) plus schema_migrations,
		// then re-applies all migrations from scratch: a clean namespace with
		// today's schema. Gateway-owned tables in the same database are never
		// touched.
		//
		// NEVER call this on a namespace with real users.
		// Newest first: a table is dropped before the tables it was created to
		// reference, so an enforced foreign key never refuses the drop.
		owned := runner.OwnedTables()
		tables := make([]string, 0, len(owned)+1)
		for i := len(owned) - 1; i >= 0; i-- {
			tables = append(tables, owned[i])
		}
		// Migration tracker — last, so we lose track only after the data is gone.
		tables = append(tables, "schema_migrations")
		for _, t := range tables {
			// sql-lint: unchecked — the admin reset drops every table the migrations own, by the names the migration files declare (runner.OwnedTables).
			if _, err := oh.DBExecuteV2(fmt.Sprintf("DROP TABLE IF EXISTS %s", t), nil); err != nil {
				ackFailure("RESET_FAILED", within("drop "+t, err), false)
				return
			}
		}
		// Re-init schema_migrations + run all migrations.
		runner2, err := NewMigrator(migrationsFS, schemaMigrationsDDL, "server")
		if err != nil {
			ackFailure("MIGRATOR_INIT_FAILED", err, false)
			return
		}
		applied, err := runner2.ApplyPending()
		if err != nil {
			ackFailure("MIGRATION_FAILED", err, false)
			return
		}
		oh.AckOk(map[string]interface{}{
			"reset":          true,
			"applied":        applied,
			"tables_dropped": len(tables),
			"timestamp":      oh.NowMillis(),
		})
	case "", "apply":
		applied, held, err := runner.ApplyPendingHolding(req.Hold)
		if refusal, ok := err.(*holdRefusal); ok {
			oh.AckError("VALIDATION_FAILED", refusal.told, false)
			return
		}
		if behind, ok := err.(*behindBaseline); ok {
			oh.LogError("[migrate] NAMESPACE_BEHIND_BASELINE: " + behind.told)
			oh.AckError("NAMESPACE_BEHIND_BASELINE", behind.told, false)
			return
		}
		if err != nil {
			ackFailure("MIGRATION_FAILED", err, false)
			return
		}
		if held == nil {
			held = []string{}
		}
		oh.AckOk(map[string]interface{}{
			"applied":   applied,
			"held":      held,
			"timestamp": oh.NowMillis(),
		})
	default:
		oh.AckError("VALIDATION_FAILED", fmt.Sprintf("unknown action %q: apply (the default), status or reset", req.Action), false)
	}
}

// ackFailure answers a failed run with the runner's own words and logs the
// database's: a host error can name tables, columns and
// values, and the answer is no place for them, even to the namespace's admin,
// the only caller of this internal function. The operator reads the detail
// with `orama function logs migrate`; the answer names the step and, for a
// refused statement, which one and what was rolled back, and carries the
// database's classification (db_code) when there is one.
func ackFailure(code string, err error, retryable bool) {
	oh.LogError("[migrate] " + code + ": " + err.Error())
	f, ok := err.(*failure)
	if !ok {
		// Every error the runner returns is a *failure; anything else is a bug
		// of this file, and its text is still kept out of the answer.
		f = &failure{told: "the runner failed", cause: err}
	}
	msg := f.told
	if f.cause != nil {
		msg += " (the database's answer is in `orama function logs migrate`)"
	}
	// A type assertion, never errors.As (see transactionFailure).
	if dbErr, isDBErr := f.cause.(*oh.DBError); isDBErr {
		oh.AckErrorWithDetails(code, msg, retryable, map[string]interface{}{"db_code": string(dbErr.Code)})
		return
	}
	oh.AckError(code, msg, retryable)
}
