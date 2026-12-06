//go:build !wasip1

// What prune-pending-users deletes, as statements tests/specs/prune-pending-sql
// RUNS against db/schema.server.sql (tests/vectors/prune-pending-ops.json).
// Regenerate after a deliberate change:
// WRITE_PRUNE_PENDING_VECTORS=1 go test -run TestPrune_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestPrune_vectors(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]string{
		{"name": "wallets", "sql": pruneWalletsSQL},
		{"name": "profiles", "sql": pruneProfilesSQL},
		{"name": "keyrings", "sql": pruneKeyringsSQL},
		{"name": "escrows", "sql": pruneEscrowsSQL},
		{"name": "signer_keys", "sql": pruneSignerKeysSQL},
		{"name": "users", "sql": pruneUsersSQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "prune-pending-ops.json")
	if os.Getenv("WRITE_PRUNE_PENDING_VECTORS") == "1" {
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
		t.Fatal("the prune statements changed: WRITE_PRUNE_PENDING_VECTORS=1 go test -run TestPrune_vectors .")
	}
}

// The whole bug is one clause that can vanish in a refactor
// without anything failing for months — a vanished account's row is the
// tombstone users-reconcile reads, and `is_active = 0` is its state too.
func TestPrune_everyStatementOfTheCascadeKeepsTheTombstone(t *testing.T) {
	ops := pruneStatements()
	if len(ops) != 6 {
		t.Fatalf("six statements; got %d", len(ops))
	}
	for i, op := range ops {
		// MUTATION: `deleted_at IS NULL` dropped from either statement — a
		// vanished account's wallets, or its row, go on the next run.
		if !strings.Contains(op.SQL, "deleted_at IS NULL") {
			t.Fatalf("statement %d does not exclude a vanished account: %s", i, op.SQL)
		}
		// MUTATION: the shared predicate restated by hand and drifting.
		if !strings.Contains(op.SQL, pendingWhere) {
			t.Fatalf("statement %d does not use the shared predicate: %s", i, op.SQL)
		}
	}
}

// The wallets and profiles statements select THROUGH the users rows, so
// they have to run first; reversed they find nothing and strand their rows for
// good (the profiles of the cascade).
func TestPrune_childrenGoBeforeTheirParent(t *testing.T) {
	ops := pruneStatements()
	// MUTATION: the parent first.
	if !strings.HasPrefix(ops[0].SQL, "DELETE FROM wallets") || !strings.HasPrefix(ops[1].SQL, "DELETE FROM profiles") ||
		!strings.HasPrefix(ops[2].SQL, "DELETE FROM profile_keyrings") || !strings.HasPrefix(ops[3].SQL, "DELETE FROM profile_escrows") ||
		!strings.HasPrefix(ops[4].SQL, "DELETE FROM profile_signer_keys") || !strings.HasPrefix(ops[5].SQL, "DELETE FROM users") {
		t.Fatalf("wallets, profiles, keyrings, escrows, signer keys, then users; got %q", []string{ops[0].SQL, ops[1].SQL, ops[2].SQL, ops[3].SQL, ops[4].SQL, ops[5].SQL})
	}
}

// One commit. Two sequential statements let a signup finalise
// between them (an active account with no wallets) and a failure after the
// first leave the rest to the next run.
func TestPrune_theCascadeIsOneTransaction(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":3},{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":2}]}`}

	ack := oh.RunMain(t, main, `{}`)

	// MUTATION: back to two oh.DBExecute calls.
	if len(oh.Host.TxOps) != 1 || len(oh.Host.Executes) != 0 {
		t.Fatalf("one transaction, no loose statement; tx %d, exec %d", len(oh.Host.TxOps), len(oh.Host.Executes))
	}
	if !strings.Contains(ack, `"deleted_wallets":3`) || !strings.Contains(ack, `"deleted_keyrings":1`) || !strings.Contains(ack, `"deleted_escrows":1`) ||
		!strings.Contains(ack, `"deleted_users":2`) {
		t.Fatalf("each statement's own count; got %s", ack)
	}
}

// A cascade that rolled back is an error, never a run that deleted nothing.
func TestPrune_aRolledBackCascadeIsReported(t *testing.T) {
	oh.ResetHost()
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":3,"results":[{"kind":"exec","rows_affected":3},{"kind":"exec","rows_affected":1},{"kind":"exec","rows_affected":1},{"kind":"exec","error":"disk I/O error"}]}`}

	ack := oh.RunMain(t, main, `{}`)

	// MUTATION: the error dropped — "deleted_users":0 reads as a quiet night.
	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, "STORAGE_ERROR") {
		t.Fatalf("a rollback is reported; got %s", ack)
	}
}
