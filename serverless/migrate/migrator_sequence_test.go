//go:build !wasip1

// The statement sequence the runner sends the host for an empty namespace, written out for tests/specs/migrate-sql.test.ts, which RUNS
// it against a real SQLite: that every server migration applies with no
// statement failing, which is what lets the runner tolerate nothing.
//
// Not a committed vector: it would go stale with every migration anyone adds.
// The spec asks for it fresh — it runs `go test -run TestMigrate_sequence` with
// MIGRATE_SEQUENCE_OUT set to a path, and reads what this wrote.
package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

type sequenceOp struct {
	SQL  string        `json:"sql"`
	Args []interface{} `json:"args,omitempty"`
}

type sequenceMigration struct {
	Version      int            `json:"version"`
	Name         string         `json:"name"`
	Transactions [][]sequenceOp `json:"transactions"`
}

type sequence struct {
	Ensure     []string            `json:"ensure"`
	Migrations []sequenceMigration `json:"migrations"`
}

func TestMigrate_sequence(t *testing.T) {
	// The migrations as the repository holds them, not the staged copy.
	m, err := NewMigrator(os.DirFS(filepath.Join("..", "..", "db")), schemaMigrationsDDL, "server")
	if err != nil {
		t.Fatal(err)
	}
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[]}`} // an empty namespace: nothing applied
	for range m.all {
		// One answer per transaction is plenty: a migration needs at most two.
		oh.Host.TxResults = append(oh.Host.TxResults, oh.TxAuto, oh.TxAuto)
	}
	n, err := m.ApplyPending()
	if err != nil || n != len(m.all) {
		t.Fatalf("applied %d of %d, err %v", n, len(m.all), err)
	}

	out := sequence{}
	for _, e := range oh.Host.Executes {
		out.Ensure = append(out.Ensure, e.Query)
	}
	next := 0
	for _, raw := range oh.Host.TxOps {
		var b txBatch
		if err := json.Unmarshal([]byte(raw), &b); err != nil {
			t.Fatal(err)
		}
		ops := make([]sequenceOp, 0, len(b.Ops))
		for _, op := range b.Ops {
			ops = append(ops, sequenceOp{op.SQL, op.Args})
		}
		mig := m.all[next]
		if len(out.Migrations) == 0 || out.Migrations[len(out.Migrations)-1].Version != mig.Version {
			out.Migrations = append(out.Migrations, sequenceMigration{Version: mig.Version, Name: mig.Name})
		}
		cur := &out.Migrations[len(out.Migrations)-1]
		cur.Transactions = append(cur.Transactions, ops)
		// The row closes a migration.
		if last := ops[len(ops)-1]; last.SQL == markerSQL {
			next++
		}
	}
	if next != len(m.all) {
		t.Fatalf("%d migrations closed by their row, %d expected", next, len(m.all))
	}

	path := os.Getenv("MIGRATE_SEQUENCE_OUT")
	if path == "" {
		return
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(out); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
}

// The embedded copy db:stage:server makes is what ships in the wasm; it must be
// the repository's migrations, byte for byte.
func TestStagedMigrationsAreTheRepositorys(t *testing.T) {
	entries, err := migrationsFS.ReadDir("migrations")
	if err != nil {
		t.Fatal(err)
	}
	checked := 0
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		staged, err := migrationsFS.ReadFile("migrations/" + e.Name())
		if err != nil {
			t.Fatal(err)
		}
		source, err := os.ReadFile(filepath.Join("..", "..", "db", "migrations", e.Name()))
		if err != nil || !bytes.Equal(staged, source) {
			t.Fatalf("%s: the staged copy differs from db/migrations — run pnpm db:stage:server (err %v)", e.Name(), err)
		}
		checked++
	}
	files, _ := filepath.Glob(filepath.Join("..", "..", "db", "migrations", "*.sql"))
	if checked != len(files) {
		t.Fatalf("staged %d files, db/migrations holds %d — run pnpm db:stage:server", checked, len(files))
	}
}
