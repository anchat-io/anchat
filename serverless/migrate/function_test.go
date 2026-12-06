//go:build !wasip1

package main

import (
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

// ackOf runs ackFailure with stdout swapped for a pipe and returns the answer.
func ackOf(t *testing.T, code string, err error) oh.ErrEnvelope {
	t.Helper()
	outR, outW, perr := os.Pipe()
	if perr != nil {
		t.Fatalf("stdout pipe: %v", perr)
	}
	defer outR.Close()
	orig := os.Stdout
	os.Stdout = outW
	ackFailure(code, err, false)
	os.Stdout = orig
	outW.Close()
	raw, rerr := io.ReadAll(outR)
	if rerr != nil {
		t.Fatalf("read ack: %v", rerr)
	}
	var env oh.ErrEnvelope
	if uerr := json.Unmarshal(raw, &env); uerr != nil {
		t.Fatalf("decode ack %q: %v", raw, uerr)
	}
	return env
}

// The database's words go to the log, never into the answer; the
// answer still names the migration, the statement and the rollback.
func TestAckFailure_keepsTheDatabaseTextOutOfTheAnswer(t *testing.T) {
	const reason = "no such column: secret_column_name"
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[]}`}
	oh.Host.TxResults = []string{rollbackAt(1, reason, 3)}
	r := runnerOf(syntheticMigration(901, "migrate_test_b", "CREATE TABLE migrate_test_b (x INTEGER)", "INSERT INTO migrate_test_b VALUES (1)", "CREATE INDEX migrate_test_b_x ON migrate_test_b (x)"))
	_, err := r.ApplyPending()
	if err == nil {
		t.Fatal("the refused transaction fails the run")
	}

	env := ackOf(t, "MIGRATION_FAILED", err)
	msg := env.Error.Message
	// MUTATION: ackFailure answering err.Error() puts the reason in the answer.
	if strings.Contains(msg, "secret_column_name") {
		t.Fatalf("the answer carries the database's text: %q", msg)
	}
	for _, want := range []string{"0901_migrate_test_b", "stmt 2/3", "rolled back", "orama function logs migrate"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("the answer names %q; got %q", want, msg)
		}
	}
	if env.Ok || env.Error.Code != "MIGRATION_FAILED" || env.Error.Details["db_code"] == nil {
		t.Fatalf("want MIGRATION_FAILED with its db_code; got %+v", env)
	}
	logged := strings.Join(oh.Host.Logs, "\n")
	if !strings.Contains(logged, reason) {
		t.Fatalf("the log keeps the database's text; logs: %s", logged)
	}
}

// A failure of the runner's own (a file the build embeds) has no database text
// and is answered whole.
func TestAckFailure_answersTheRunnersOwnWordsWhole(t *testing.T) {
	oh.ResetHost()
	env := ackOf(t, "MIGRATOR_INIT_FAILED", &failure{told: "duplicate migration version 7 (0007_a.sql and 0007_b.sql)"})
	if env.Error.Message != "duplicate migration version 7 (0007_a.sql and 0007_b.sql)" {
		t.Fatalf("got %q", env.Error.Message)
	}
}
