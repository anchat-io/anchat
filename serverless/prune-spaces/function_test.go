//go:build !wasip1

// The per-Space rows of an ended Space go, and only those. What
// each statement removes is EXECUTED in tests/specs/prune-spaces-sql.test.ts,
// from the vector this file writes; here is the function around them.
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func spacesRows(ids ...string) string {
	rows := make([]string, 0, len(ids))
	for _, id := range ids {
		rows = append(rows, `{"space_id":"`+id+`"}`)
	}
	return `{"rows":[` + strings.Join(rows, ",") + `]}`
}

func committed(mutes, videoMutes, seats int) string {
	return `{"committed":true,"results":[{"kind":"exec","rows_affected":` + strconv.Itoa(mutes) +
		`},{"kind":"exec","rows_affected":` + strconv.Itoa(videoMutes) +
		`},{"kind":"exec","rows_affected":` + strconv.Itoa(seats) + `}]}`
}

const keptNone = `{"rows":[{"owed":0,"held":0}]}`

func TestPruneSpaces_aBatchIsOneCommitOfThreeStatementsTheSeatsLast(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{spacesRows("s1", "s2"), `{"rows":[{"owed":3,"held":0}]}`}
	oh.Host.TxResults = []string{committed(4, 1, 9)}

	out := oh.RunMain(t, main, `{}`)

	for _, want := range []string{`"ok":true`, `"spaces_selected":2`, `"seats":9`, `"mutes":4`,
		`"video_mutes":1`, `"drained":true`, `"kept_owed":3`, `"kept_held":0`} {
		if !strings.Contains(out, want) {
			t.Fatalf("want %s in %s", want, out)
		}
	}
	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("one commit, got %d", len(oh.Host.TxOps))
	}
	var batch struct {
		Ops []oh.DBOp `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the seats not last — a crash between statements would leave
	// mutes whose proof that nothing is owed is gone. (One commit, but the
	// order is also the contract of the report.)
	want := []string{deleteMutesSQL, deleteVideoMutesSQL, deleteSeatsSQL}
	if len(batch.Ops) != len(want) {
		t.Fatalf("%d statements", len(batch.Ops))
	}
	for i, op := range batch.Ops {
		if op.SQL != want[i] {
			t.Fatalf("statement %d is %q", i, op.SQL)
		}
		if len(op.Args) != 1 || op.Args[0] != `["s1","s2"]` {
			t.Fatalf("statement %d binds %v: the Spaces the read selected", i, op.Args)
		}
	}
}

func TestPruneSpaces_aSpaceKeepsItsSpacesRow(t *testing.T) {
	// The ended Space is the record that tells "pruned" from "never existed"
	// (SPACE_ENDED against NOT_FOUND).
	for _, sql := range []string{deleteMutesSQL, deleteVideoMutesSQL, deleteSeatsSQL, spacesToPruneSQL, keptSQL} {
		// MUTATION: the Space itself deleted with its rows.
		if strings.Contains(sql, "DELETE FROM spaces") {
			t.Fatalf("the spaces row is kept:\n%s", sql)
		}
	}
	for _, sql := range []string{deleteMutesSQL, deleteVideoMutesSQL, deleteSeatsSQL} {
		for _, must := range []string{
			// MUTATION: no check that the Space ended — a live Space's seats go.
			"s.ended_at IS NOT NULL",
			// MUTATION: no check for a kick still owed or a seat held.
			"q.left_at IS NULL OR q.released_at IS NULL",
		} {
			if !strings.Contains(sql, must) {
				t.Fatalf("every delete re-checks %q:\n%s", must, sql)
			}
		}
	}
}

func TestPruneSpaces_nothingToPruneCommitsNothing(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{spacesRows(), keptNone}

	out := oh.RunMain(t, main, `{}`)

	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"drained":true`) ||
		!strings.Contains(out, `"spaces_selected":0`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("nothing selected, nothing committed; got %s (%d commits)", out, len(oh.Host.TxOps))
	}
}

func TestPruneSpaces_aBacklogIsCutAtTheRunsBudgetAndSaidSo(t *testing.T) {
	oh.ResetHost()
	full := make([]string, pruneSpacesBatch)
	for i := range full {
		full[i] = "s" + strconv.Itoa(i)
	}
	for i := 0; i < pruneSpacesRounds; i++ {
		oh.Host.QueryResults = append(oh.Host.QueryResults, spacesRows(full...))
		oh.Host.TxResults = append(oh.Host.TxResults, committed(1, 1, 1))
	}
	oh.Host.QueryResults = append(oh.Host.QueryResults, keptNone)

	out := oh.RunMain(t, main, `{}`)

	// MUTATION: a run that reports drained when it only ran out of rounds.
	if !strings.Contains(out, `"drained":false`) || len(oh.Host.TxOps) != pruneSpacesRounds ||
		!strings.Contains(out, `"spaces_selected":`+strconv.Itoa(pruneSpacesBatch*pruneSpacesRounds)) {
		t.Fatalf("%d commits; got %s", len(oh.Host.TxOps), out)
	}
}

func TestPruneSpaces_spacesThatNoLongerQualifyAreNotSelectedAgainForever(t *testing.T) {
	oh.ResetHost()
	full := make([]string, pruneSpacesBatch)
	for i := range full {
		full[i] = "s" + strconv.Itoa(i)
	}
	oh.Host.QueryResults = []string{spacesRows(full...), keptNone}
	oh.Host.TxResults = []string{committed(0, 0, 0)}

	out := oh.RunMain(t, main, `{}`)

	if len(oh.Host.TxOps) != 1 || !strings.Contains(out, `"drained":false`) {
		t.Fatalf("a batch that deleted nothing ends the run, not drained; got %s (%d commits)", out, len(oh.Host.TxOps))
	}
}

func TestPruneSpaces_aReadThatFailedIsAnErrorNeverNothingToPrune(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{`{"rows":[],"error":"disk I/O error"}`}

	out := oh.RunMain(t, main, `{}`)

	if strings.Contains(out, `"ok":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a failed read is reported, never acked ok; got %s", out)
	}
}

func TestPruneSpaces_aCommitThatFailedIsAnError(t *testing.T) {
	oh.ResetHost()
	oh.Host.QueryResults = []string{spacesRows("s1")}
	oh.Host.TxResults = []string{`{"committed":false,"failed_index":2,"results":[]}`}

	out := oh.RunMain(t, main, `{}`)

	if strings.Contains(out, `"ok":true`) {
		t.Fatalf("a failed commit is reported, never acked ok; got %s", out)
	}
}

func TestPruneSpaces_theKeptSpacesAreCountedByWhyOrReportedAbsent(t *testing.T) {
	// A count that could not be read is null: "none kept" is a fact, "not
	// counted" is another.
	oh.ResetHost()
	oh.Host.QueryResults = []string{spacesRows(), `{"rows":[],"error":"disk I/O error"}`}
	out := oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"kept_owed":null`) ||
		!strings.Contains(out, `"kept_held":null`) {
		t.Fatalf("an uncounted read is null, not 0; got %s", out)
	}

	// A seat held in an ended Space is never expected: said, and kept.
	oh.ResetHost()
	oh.Host.QueryResults = []string{spacesRows(), `{"rows":[{"owed":0,"held":2}]}`}
	out = oh.RunMain(t, main, `{}`)
	if !strings.Contains(out, `"kept_held":2`) {
		t.Fatalf("held counted apart from owed; got %s", out)
	}
	said := false
	for _, l := range oh.Host.Logs {
		said = said || strings.Contains(l, "a seat is held in an ended Space")
	}
	if !said {
		t.Fatalf("a held seat in an ended Space is said; logs %v", oh.Host.Logs)
	}
}

// The statements, for tests/specs/prune-spaces-sql to EXECUTE against a real
// SQLite with db/schema.server.sql (tests/vectors/prune-spaces-ops.json). Fails
// when a statement changes and the vector was not written again:
// WRITE_PRUNE_SPACES_VECTORS=1 go test -count=1 -run TestPruneSpaces_vector .
func TestPruneSpaces_vector(t *testing.T) {
	ids := `["space-1"]`
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "select", "ops": []map[string]interface{}{
			{"kind": "query", "sql": spacesToPruneSQL, "args": []interface{}{pruneSpacesBatch}},
		}},
		{"name": "prune", "ops": []map[string]interface{}{
			{"kind": "exec", "sql": deleteMutesSQL, "args": []interface{}{ids}},
			{"kind": "exec", "sql": deleteVideoMutesSQL, "args": []interface{}{ids}},
			{"kind": "exec", "sql": deleteSeatsSQL, "args": []interface{}{ids}},
		}},
		{"name": "kept", "ops": []map[string]interface{}{
			{"kind": "query", "sql": keptSQL},
		}},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "prune-spaces-ops.json")
	if os.Getenv("WRITE_PRUNE_SPACES_VECTORS") == "1" {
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
		t.Fatal("the prune statements changed: run tests/specs/prune-spaces-sql against the new ones — " +
			"WRITE_PRUNE_SPACES_VECTORS=1 go test -count=1 -run TestPruneSpaces_vector .")
	}
}
