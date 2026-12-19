//go:build !wasip1

// storage.clear-attachments' statements as shared vectors
// (tests/vectors/storage-clear-ops.json), RUN against a real SQLite by
// tests/specs/storage-clear-sql.test.ts: the request's one commit — which rows
// and claims, by which clock, what it queues and announces — and a marking
// change's job, which releases, queues and announces the same way. Regenerate
// after a deliberate change:
// WRITE_STORAGE_CLEAR_VECTORS=1 go test -count=1 -run TestClear_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"testing"

	oh "anchat/serverless/oramahost"
)

// kickNonce is the erase kick's payload as it sits, escaped, in a commit's ops.
var kickNonce = regexp.MustCompile(`\{\\"k\\":\\"[0-9a-f]{16}\\"\}`)

func TestClear_vectors(t *testing.T) {
	type op struct {
		Kind string          `json:"kind"`
		SQL  string          `json:"sql"`
		Args json.RawMessage `json:"args"`
	}
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	batch := func(raw string) json.RawMessage {
		var b struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &b); err != nil {
			t.Fatal(err)
		}
		// The erase kick's nonce is random by design: written as a placeholder so
		// the vectors do not move with it.
		return json.RawMessage(kickNonce.ReplaceAll(b.Ops, []byte(`{\"k\":\"<nonce>\"}`)))
	}
	// The request's one commit: released, queued, announced, the eraser kicked.
	asCaller(oh.NoRecord, owedKick)
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	// A fixed clock, five minutes after the tap: the claims' release minute is
	// an argument of the commit, and the vectors must not move with the time.
	oh.Host.ClockMs = requestedMs + 5*60*1000
	oh.RunMain(t, main, clear)
	if len(oh.Host.TxOps) < 1 {
		t.Fatal("the request committed nothing")
	}
	request := batch(oh.Host.TxOps[0])

	// A change that marked rows and owes the job (a vanish): the job releases,
	// queues and announces them, then queues the claims its data names.
	oh.ResetHost()
	oh.Host.ClockMs = requestedMs + 5*60*1000
	oh.Host.RowsAffected = 1
	oh.Host.QueryResults = []string{owedWith(namedClaim),
		`{"rows":[{"attachment_id":"a1","file_id":"cid-a1","message_id":"m1","conversation_id":"c1"},
		          {"attachment_id":"a0","file_id":null,"message_id":"m0","conversation_id":"c1"}]}`}
	oh.Host.TxResults = []string{oh.TxAuto}
	if err := oh.DrainOwedUpTo("k-legacy", 0, oh.NowMillis()+10*60*1000); err != nil {
		t.Fatal(err)
	}
	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("the job's one release commit; got %d", len(oh.Host.TxOps))
	}
	var queueClaims []op
	for _, e := range oh.Host.Executes {
		if contains(e.Query, "INSERT INTO file_erasures") {
			queueClaims = append(queueClaims, op{"exec", e.Query, json.RawMessage(e.Args)})
		}
	}
	if len(queueClaims) != 1 {
		t.Fatalf("the job queues the claims once; got %d", len(queueClaims))
	}
	claimsOps, _ := json.Marshal(queueClaims)
	got := []vector{
		{"request", request},
		{"job release", batch(oh.Host.TxOps[0])},
		{"job queues claims", claimsOps},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "storage-clear-ops.json")
	if os.Getenv("WRITE_STORAGE_CLEAR_VECTORS") == "1" {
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
		t.Fatal("storage.clear-attachments' statements changed: run tests/specs/storage-clear-sql against the new ones — " +
			"WRITE_STORAGE_CLEAR_VECTORS=1 go test -count=1 -run TestClear_vectors .")
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
