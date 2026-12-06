package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCreatedTableName(t *testing.T) {
	cases := map[string]string{
		"CREATE TABLE IF NOT EXISTS device_rosters (\n  user_id TEXT\n)":       "device_rosters",
		"-- a comment\ncreate table foo(id INTEGER)":                           "foo",
		"CREATE TABLE \"quoted\" (x)":                                          "quoted",
		"CREATE INDEX IF NOT EXISTS idx_a ON a(x)":                             "",
		"ALTER TABLE device_rosters ADD COLUMN cosig TEXT":                     "",
		"CREATE TABLE IF NOT EXISTS recovery_vaults(user_id TEXT PRIMARY KEY)": "recovery_vaults",
	}
	for stmt, want := range cases {
		if got := createdTableName(stmt); got != want {
			t.Errorf("createdTableName(%q) = %q, want %q", stmt, got, want)
		}
	}
}

func TestOwnedTables_readsEveryServerMigration(t *testing.T) {
	m, err := NewMigrator(migrationsFS, schemaMigrationsDDL, "server")
	if err != nil {
		t.Fatal(err)
	}
	owned := map[string]bool{}
	for _, name := range m.OwnedTables() {
		if owned[name] {
			t.Fatalf("%s listed twice", name)
		}
		owned[name] = true
	}
	// Tables a hand-kept list had missed, and the device-roster and recovery ones.
	for _, want := range []string{"device_rosters", "device_credentials", "device_join_requests", "recovery_vaults", "pending_recoveries", "vanish_nonces"} {
		if !owned[want] {
			t.Errorf("reset would leave %s behind", want)
		}
	}
	if owned["push_devices"] {
		t.Error("push_devices is the gateway's, never the reset's")
	}
}

// A trigger is one statement, its body's `;` included (migration 0111).
func TestSplitStatements_keepsATriggerWhole(t *testing.T) {
	got := splitStatements(`CREATE TABLE a (x INTEGER);
CREATE TRIGGER IF NOT EXISTS a_gone AFTER DELETE ON a
BEGIN
  DELETE FROM b WHERE x = OLD.x;
  DELETE FROM c WHERE x = OLD.x;
END;
CREATE INDEX i ON a (x);`)
	if len(got) != 3 {
		t.Fatalf("three statements, the trigger whole; got %d: %q", len(got), got)
	}
	if !strings.HasPrefix(got[1], "CREATE TRIGGER") || !strings.HasSuffix(got[1], "END") ||
		strings.Count(got[1], ";") != 2 {
		// MUTATION: no trigger rule — the body cut at its first `;`.
		t.Fatalf("the trigger and its body's two statements; got %q", got[1])
	}
	// A column named like END does not close it early.
	got = splitStatements("CREATE TRIGGER t AFTER UPDATE ON a BEGIN UPDATE a SET legend = 1; END;")
	if len(got) != 1 {
		t.Fatalf("one statement; got %q", got)
	}
}

// Every trigger of every real migration file comes out whole, the comments
// above it included (a comment before the statement hid the
// trigger and its body was cut at the first `;`).
func TestSplitStatements_everyMigrationsTriggerIsWhole(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("..", "..", "db", "migrations", "*.sql"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no migrations found: %v", err)
	}
	triggers := 0
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		want := strings.Count(strings.ToUpper(string(raw)), "CREATE TRIGGER")
		got := 0
		for _, stmt := range splitStatements(string(raw)) {
			head := strings.ToUpper(skipLeadingComments(stmt))
			if strings.HasPrefix(head, "END") {
				t.Fatalf("%s: a bare END — a trigger was cut: %q", filepath.Base(f), stmt)
			}
			if !strings.HasPrefix(head, "CREATE TRIGGER") {
				continue
			}
			got++
			if !strings.HasSuffix(strings.ToUpper(stmt), "END") {
				t.Fatalf("%s: a trigger that does not end in END: %q", filepath.Base(f), stmt)
			}
		}
		// MUTATION: no comment skip in inTrigger — 0111 splits into 9 pieces.
		if got != want {
			t.Fatalf("%s: %d triggers in the file, %d whole after the split", filepath.Base(f), want, got)
		}
		triggers += got
	}
	if triggers == 0 {
		t.Fatal("no trigger read at all — the test proves nothing")
	}
}
