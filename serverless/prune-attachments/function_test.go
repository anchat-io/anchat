//go:build !wasip1

// Each run releases the claims past their expiry and queues their files for
// erasure — routine deletes, never ahead of a privacy one — queues again any
// released claim whose erase was lost, starts the eraser, and owes again any
// lost erase job first. It makes no storage call and reads no message row.
//
// RULE FOR THIS FILE: every case traces to that contract.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const clock = int64(1790000000000)

const noLostJobs = `{"rows":[]}`

func logs() string { return strings.Join(oh.Host.Logs, "\n") }

func run(t *testing.T) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = []string{noLostJobs, noLostJobs}
	oh.Host.TxResults = []string{oh.TxAuto}
	return oh.RunMain(t, main, `{}`)
}

func TestPrune_expiredClaimsAreQueuedAsRoutineBeforeTheyAreReleasedInOneCommit(t *testing.T) {
	ack := run(t)

	ops := oh.CommitWith(t, "INSERT INTO file_erasures", "UPDATE file_claims SET released_min")
	var order []string
	for _, op := range ops {
		switch {
		case strings.Contains(op.SQL, "released_min IS NULL AND expires_min <= ?") && strings.Contains(op.SQL, "INSERT"):
			order = append(order, "queue expired")
			// MUTATION: expired files evicted at once — every node pays for a
			// retention's routine delete.
			if fmt.Sprint(op.Args[0]) != "0" {
				t.Fatalf("an expiry is a routine delete; args %v", op.Args)
			}
		case strings.Contains(op.SQL, "UPDATE file_claims SET released_min"):
			order = append(order, "release")
		case strings.Contains(op.SQL, "released_min IS NOT NULL"):
			order = append(order, "queue released")
		}
	}
	// MUTATION: released first — the privacy pass queues an expiry as a privacy
	// delete; or queued after the release reads nothing expired.
	if strings.Join(order, ",") != "queue expired,release,queue released" {
		t.Fatalf("queued, released, the lost ones queued; got %v", order)
	}
	// MUTATION: the eraser not started — the files wait for its next minute.
	kicked := false
	for _, p := range oh.Host.Publishes {
		kicked = kicked || p.Topic == oh.EraseKickTopic
	}
	if !kicked || !strings.Contains(ack, `"ok":true`) {
		t.Fatalf("the eraser started; publishes %v ack %s", oh.Host.Publishes, ack)
	}
	// MUTATION: a storage call back in the pass.
	if len(oh.FileDeleteCalls) != 0 {
		t.Fatalf("no storage call; got %v", oh.FileDeleteCalls)
	}
}

func TestPrune_readsNoMessageRow(t *testing.T) {
	run(t)
	for _, q := range append(append([]oh.SQLCall{}, oh.Host.Queries...), oh.Host.Executes...) {
		if strings.Contains(q.Query, "FROM messages") || strings.Contains(q.Query, "FROM message_attachments ma JOIN") {
			t.Fatalf("no message row is read; got %s", q.Query)
		}
	}
}

func TestPrune_aCommitThatFailsIsAnErrorNotNothingToDo(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = []string{noLostJobs, noLostJobs}
	oh.Host.TxResults = []string{`{"error":"down"}`}
	ack := oh.RunMain(t, main, `{}`)
	if !strings.Contains(ack, `"ok":false`) {
		t.Fatalf("a failure is said; got %s", ack)
	}
}

// What the run sends, as shared vectors executed on a real SQLite with
// db/schema.server.sql (tests/vectors/prune-attachments-ops.json). Regenerate
// after a deliberate change:
// WRITE_PRUNE_ATTACHMENTS_VECTORS=1 go test -run TestPrune_vectors .
func TestPrune_vectors(t *testing.T) {
	type op struct {
		SQL  string        `json:"sql"`
		Args []interface{} `json:"args"`
	}
	var pass []op
	for _, o := range passOps(100) {
		pass = append(pass, op{o.SQL, o.Args})
	}
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "expired_claims", "sql": expiredClaimsSQL},
		{"name": "release_expired", "sql": releaseExpiredSQL},
		{"name": "released_claims", "sql": releasedClaimsSQL},
		{"name": "pass at minute 100", "sql": "", "ops": pass},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "prune-attachments-ops.json")
	if os.Getenv("WRITE_PRUNE_ATTACHMENTS_VECTORS") == "1" {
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
		t.Fatal("the statements changed: WRITE_PRUNE_ATTACHMENTS_VECTORS=1 go test -run TestPrune_vectors .")
	}
}

func TestPrune_aLostEraseJobIsOwedAgainBeforeAnyClaim(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = []string{
		`{"rows":[{"k":"clear:abc"}]}`, `{"rows":[{"owner":"conversation:g1"}]}`,
	}
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":1}]}`, `{"committed":true,"results":[{"rows_affected":1}]}`, oh.TxAuto}

	ack := oh.RunMain(t, main, `{}`)

	// MUTATION: the re-arm left out of the run — a vanish's files stay stored
	// for good once their job was lost.
	if !strings.Contains(ack, `"rearmed_clearings":1`) || !strings.Contains(ack, `"rearmed_releases":1`) {
		t.Fatalf("one clearing and one release owed again; got %s", ack)
	}
	if len(oh.Host.Queries) < 1 || !strings.Contains(oh.Host.Queries[0].Query, "clearing_key IS NOT NULL") {
		t.Fatalf("the re-arm reads first; got %+v", oh.Host.Queries)
	}
	if !strings.Contains(logs(), "owed again 1 clearing job(s), 1 avatar release job(s)") ||
		strings.Contains(logs(), "clear:abc") || strings.Contains(logs(), "g1") {
		t.Fatalf("said loudly, counts only; logs %s", logs())
	}
}

func TestPrune_aReArmReadThatFailsFailsTheRunAfterTheClaims(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.QueryResults = []string{``, noLostJobs}
	oh.Host.TxResults = []string{oh.TxAuto}

	ack := oh.RunMain(t, main, `{}`)

	// MUTATION: a failed read taken for "no lost job".
	if !strings.Contains(ack, `"ok":false`) || !strings.Contains(ack, "erase jobs again failed") {
		t.Fatalf("a re-arm read that failed fails the run; got %s", ack)
	}
	// MUTATION: the run stopping at the re-arm — the DM files' erase waits on it.
	claims := false
	for _, tx := range oh.Host.TxOps {
		claims = claims || strings.Contains(tx, "file_claims")
	}
	if !claims {
		t.Fatalf("the claims are released all the same; tx %v", oh.Host.TxOps)
	}
}
