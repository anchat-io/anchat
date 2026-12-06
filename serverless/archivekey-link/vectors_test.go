//go:build !wasip1

// archivekey.link's commit as shared vectors (tests/vectors/archivekey-link-ops.json),
// RUN against a real SQLite by tests/specs/archivekey-link-sql.test.ts: the guard's
// three facts, each refusal built from the state it was refused on, and the upsert
// of the caller's own row. Regenerate after
// a deliberate change:
// WRITE_ARCHIVEKEY_LINK_VECTORS=1 go test -count=1 -run TestLink_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestLink_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	// The read before the commit is scripted as a member's, so every case reaches
	// its commit: what the commit does on any other state is the executed spec's
	// subject.
	cases := []struct{ name, body string }{
		{"one link, key B under key C", linkBody(body{"nonce": "l-1"})},
		{"the same pair sealed again, and key A under key B", linkBody(body{"nonce": "l-2",
			"links": []body{linkOf(keyC, keyB, sealedY), linkOf(keyB, keyA, sealedZ)}})},
	}
	var got []vector
	for _, c := range cases {
		script(registeredDev, isMember)
		ack := oh.RunMain(t, main, c.body)
		writes := oh.WriteTxs(t)
		if len(writes) != 1 {
			t.Fatalf("%s: one commit, got %d (%s)", c.name, len(writes), ack)
		}
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(writes[0]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "archivekey-link-ops.json")
	if os.Getenv("WRITE_ARCHIVEKEY_LINK_VECTORS") == "1" {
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
		t.Fatal("archivekey.link's statements changed: run tests/specs/archivekey-link-sql against the new ones — " +
			"WRITE_ARCHIVEKEY_LINK_VECTORS=1 go test -count=1 -run TestLink_vectors .")
	}
}
