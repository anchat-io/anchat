//go:build !wasip1

// The exact statements receipt.cursor.update commits, as shared vectors
// (tests/vectors/receipt-cursor-update-ops.json): this test fails when the code no longer
// produces them, and tests/specs/receipt-cursor-update-sql.test.ts RUNS them against a real
// SQLite with db/schema.server.sql. Regenerate after a
// deliberate change:
// WRITE_RECEIPT_CURSOR_UPDATE_VECTORS=1 go test -count=1 -run TestReceiptCursorUpdate_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

// commitOf runs `body` with the host scripted by `prepare` (and a fixed clock,
// so the vectors are the same on every run) and returns the commit it sent.
func commitOf(t *testing.T, prepare func(), body string) json.RawMessage {
	t.Helper()
	prepare()
	oh.Host.ClockMs = 1790000000000
	oh.RunMain(t, main, body)
	if len(oh.Host.TxOps) != 1 {
		t.Fatalf("want one commit, got %d", len(oh.Host.TxOps))
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

func TestReceiptCursorUpdate_vectors(t *testing.T) {
	got := []sqlVector{
		// One commit for every reader: whether the reader is hidden is decided
		// by its SQL, against the rows the spec seeds.
		{"advance to 41", commitOf(t, func() { script("41", oh.TxAuto) }, advance)},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "receipt-cursor-update-ops.json")
	if os.Getenv("WRITE_RECEIPT_CURSOR_UPDATE_VECTORS") == "1" {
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
		t.Fatal("receipt.cursor.update's statements changed: run tests/specs/receipt-cursor-update-sql against the new ones — " +
			"WRITE_RECEIPT_CURSOR_UPDATE_VECTORS=1 go test -count=1 -run TestReceiptCursorUpdate_vectors .")
	}
}
