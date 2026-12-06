//go:build !wasip1

// group-card.publish's commit as shared vectors (tests/vectors/group-card-publish-ops.json),
// RUN against a real SQLite by tests/specs/group-card-publish-sql.test.ts: the guard's
// five facts, each refusal built from the state it was refused on, the upsert and
// the take-down. Regenerate after a deliberate change:
// WRITE_GROUP_CARD_PUBLISH_VECTORS=1 go test -count=1 -run TestPublish_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestPublish_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	// The read before the commit is scripted to agree with each request, so every
	// case reaches its commit: what the commit does on any other state is the
	// executed spec's subject.
	cases := []struct{ name, position, body string }{
		{"a first card at epoch 1 over no row", stands(1, 1, 1, 1, "", 0), publishBody(body{"nonce": "c-1"})},
		{"a card at epoch 2 under another key over the first", stands(1, 1, 1, 2, keyA, 1),
			publishBody(body{"nonce": "c-2", "expected": at(keyA, 1), "card": cardOf(keyB, 2, sealedB)})},
		{"the second card taken down", stands(1, 1, 1, 2, keyB, 2),
			publishBody(body{"nonce": "c-3", "expected": at(keyB, 2), "card": nil})},
		{"a take-down by a writer that read no row", stands(1, 1, 1, 1, "", 0),
			publishBody(body{"nonce": "c-4", "card": nil})},
	}
	var got []vector
	for _, c := range cases {
		script(registeredDev, c.position)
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
	path := filepath.Join("..", "..", "tests", "vectors", "group-card-publish-ops.json")
	if os.Getenv("WRITE_GROUP_CARD_PUBLISH_VECTORS") == "1" {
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
		t.Fatal("group-card.publish's statements changed: run tests/specs/group-card-publish-sql against the new ones — " +
			"WRITE_GROUP_CARD_PUBLISH_VECTORS=1 go test -count=1 -run TestPublish_vectors .")
	}
}
