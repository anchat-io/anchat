//go:build !wasip1

// keyring.publish's commit as shared vectors (tests/vectors/keyring-publish-ops.json),
// RUN in sequence against a real SQLite by tests/specs/keyring-publish-sql.test.ts: the compare-and-set on the keyring's version, the epoch rule,
// the refusals by name, the event. Regenerate after a deliberate change:
// WRITE_KEYRING_PUBLISH_VECTORS=1 go test -count=1 -run TestKeyringPublish_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestKeyringPublish_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	cases := []struct{ name, position, body string }{
		{"a first keyring at epoch 1", stored(1, 0), publishBody(body{"nonce": "k-1"})},
		{"a second keyring over the first", stored(1, 1), publishBody(body{"nonce": "k-2", "expected_version": 1})},
		// Read at keyring version 1 by the function (the pre-check), committed after
		// another device moved it to 2: the commit's guard is what refuses it.
		{"a writer that read the keyring at version 1 after it moved to 2", stored(1, 1),
			publishBody(body{"nonce": "k-3", "expected_version": 1})},
		// Read at profile epoch 1, committed after a rotation moved the profile to 2:
		// sealed under the old root, refused by the commit's epoch term.
		{"a writer sealed under epoch 1 after the profile rotated to 2", stored(1, 2),
			publishBody(body{"nonce": "k-4", "expected_version": 2, "epoch": 1})},
		{"a keyring sealed under the new epoch", stored(2, 2), publishBody(body{"nonce": "k-5", "expected_version": 2, "epoch": 2})},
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
	path := filepath.Join("..", "..", "tests", "vectors", "keyring-publish-ops.json")
	if os.Getenv("WRITE_KEYRING_PUBLISH_VECTORS") == "1" {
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
		t.Fatal("keyring.publish's statements changed: run tests/specs/keyring-publish-sql against the new ones — " +
			"WRITE_KEYRING_PUBLISH_VECTORS=1 go test -count=1 -run TestKeyringPublish_vectors .")
	}
}
