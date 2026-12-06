//go:build !wasip1

// storage.clear-attachments' statements as shared vectors
// (tests/vectors/storage-clear-ops.json), RUN against a real SQLite by
// tests/specs/storage-clear-sql.test.ts: the request's mark — which rows, by
// which clock — and the job's unpin record and release. Regenerate after a
// deliberate change:
// WRITE_STORAGE_CLEAR_VECTORS=1 go test -count=1 -run TestClear_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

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
	// The request commits its mark and owes the job, and answers; the sweep
	// runs the job later, with the time for it.
	asCaller(oh.NoRecord, owedJob, owedWith(namedClaim),
		`{"rows":[{"attachment_id":"a1","file_id":"0123456789abcdef0123456789abcdef","thumbnail_file_id":"fedcba9876543210fedcba9876543210"}]}`,
		`{"rows":[{"attachment_id":"a1","file_id":"0123456789abcdef0123456789abcdef","message_id":"m1","conversation_id":"c1"},
		          {"attachment_id":"a0","file_id":null,"message_id":"m0","conversation_id":"c1"}]}`,
		oneClaim(), notInUse, notInUse)
	for i := 0; i < 8; i++ {
		oh.Host.HTTPResults = append(oh.Host.HTTPResults, `{"status":200,"body":"{\"access_token\":\"t\"}"}`)
	}
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto}
	// A fixed clock, five minutes after the tap: the claims' release minute is
	// an argument of the mark, and the vectors must not move with the time.
	oh.Host.ClockMs = requestedMs + 5*60*1000
	oh.RunMain(t, main, clear)
	if err := oh.DrainOwedUpTo(oh.RecordKey("storage.clear-attachments", "user-1", "n-1"), 0, oh.NowMillis()+10*60*1000); err != nil {
		t.Fatal(err)
	}
	if len(oh.Host.TxOps) != 2 {
		t.Fatalf("the request's commit and the job's release; got %d", len(oh.Host.TxOps))
	}
	batch := func(raw string) json.RawMessage {
		var b struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &b); err != nil {
			t.Fatal(err)
		}
		return b.Ops
	}
	executed := func(fragment string) json.RawMessage {
		for _, e := range oh.Host.Executes {
			if contains(e.Query, fragment) {
				out, _ := json.Marshal([]op{{"exec", e.Query, json.RawMessage(e.Args)}})
				return out
			}
		}
		t.Fatalf("the job executed no %q; executes %v", fragment, oh.Host.Executes)
		return nil
	}
	var pinned []op
	for _, q := range oh.Host.Queries {
		if contains(q.Query, "AS shared") {
			pinned = append(pinned, op{"query", q.Query, json.RawMessage(q.Args)})
		}
	}
	if len(pinned) != 1 {
		t.Fatalf("one read of what is pinned; got %d", len(pinned))
	}
	pinnedOps, _ := json.Marshal(pinned)
	var claimsRead, heldElsewhere []op
	for _, q := range oh.Host.Queries {
		// Whether anything but the claim itself holds its file (any other claim not released does).
		if contains(q.Query, ") AS n") && contains(q.Query, "FROM file_claims fc") {
			heldElsewhere = append(heldElsewhere, op{"query", q.Query, json.RawMessage(q.Args)})
		}
		if contains(q.Query, "SELECT file_id, attachment_id FROM file_claims") {
			claimsRead = append(claimsRead, op{"query", q.Query, json.RawMessage(q.Args)})
		}
	}
	if len(claimsRead) != 1 {
		t.Fatalf("one read of the claims released; got %d", len(claimsRead))
	}
	claimsOps, _ := json.Marshal(claimsRead)
	if len(heldElsewhere) != 1 {
		t.Fatalf("one read of whether c1's file is held elsewhere; got %d", len(heldElsewhere))
	}
	heldOps, _ := json.Marshal(heldElsewhere)
	got := []vector{
		{"mark", batch(oh.Host.TxOps[0])},
		{"read what is pinned", pinnedOps},
		{"record a1 thumbnail unpinned", executed("SET thumbnail_unpinned_at")},
		{"record a1 unpinned", executed("SET unpinned_at")},
		{"release a1 and a0", batch(oh.Host.TxOps[1])},
		{"read the claims released", claimsOps},
		{"is c1's file held elsewhere", heldOps},
		{"delete claim c1", executed("DELETE FROM file_claims")},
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
