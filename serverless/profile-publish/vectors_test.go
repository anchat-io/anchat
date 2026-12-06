//go:build !wasip1

// profile.publish's commit as shared vectors (tests/vectors/profile-publish-ops.json),
// RUN in sequence against a real SQLite by tests/specs/profile-publish-sql.test.ts: the compare-and-set on the version, the epoch rule, the
// refusals by name, the claim and the release of the avatar file. Regenerate
// after a deliberate change:
// WRITE_PROFILE_PUBLISH_VECTORS=1 go test -count=1 -run TestPublish_vectors .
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
	keyring := func(expected int64) body {
		return body{"expected_version": expected, "suite": oh.ProfileSuiteCurrent, "ciphertext": b64(make([]byte, 64))}
	}
	pub := func(nonce string, expected, epoch, version int64, claim body, kr ...body) string {
		over := body{
			"nonce": nonce, "expected_version": expected, "epoch": epoch,
			"full_blob": b64(blob("user-1", 1, epoch, version, "ios-phone", phone.Key)),
			"card_blob": b64(blob("user-1", 2, epoch, version, "ios-phone", phone.Key)),
		}
		if claim != nil {
			over["avatar_claim"] = claim
		}
		if len(kr) > 0 {
			over["keyring"] = kr[0]
		}
		// The escrow rides exactly the commits that create an epoch: the first
		// publish and every rotation; an ordinary publish carries none.
		if !(expected == 0 || len(kr) > 0) {
			over["escrow"] = nil
		}
		return publishBody(over)
	}
	// kring: where the keyring stands when a ROTATION reads it (the function reads it only then).
	cases := []struct{ name, stored, body, kring string }{
		{"a first publish", none, pub("n-1", 0, 1, 1, nil), ""},
		{"a second publish at version 1", `[{"epoch":1,"version":1}]`, pub("n-2", 1, 1, 2, nil), ""},
		// Read as version 1 by the function (the pre-check), committed after the
		// profile moved to 2: the commit's guard is what refuses it.
		{"a writer that read version 1 after it moved to 2", `[{"epoch":1,"version":1}]`, pub("n-3", 1, 1, 2, nil), ""},
		{"a rotation to epoch 2 at version 2", `[{"epoch":1,"version":2}]`, pub("n-4", 2, 2, 3, nil, keyring(0)), `[{"version":0}]`},
		// Read at keyring version 0 by the function (the pre-check); committed after
		// another device wrote the keyring (version 1): the commit's guard refuses the
		// WHOLE rotation, the epoch included.
		{"a rotation that read the keyring at version 0 after it moved to 1", `[{"epoch":1,"version":2}]`, pub("n-4b", 2, 2, 3, nil, keyring(0)), `[{"version":0}]`},
		{"a second rotation over the first keyring", `[{"epoch":2,"version":3}]`, pub("n-4c", 3, 3, 4, nil, keyring(1)), `[{"version":1}]`},
		{"an avatar set", `[{"epoch":2,"version":3}]`, pub("n-5", 3, 2, 4, body{"cid": cidA}), ""},
		{"an avatar replaced", `[{"epoch":2,"version":4}]`, pub("n-6", 4, 2, 5, body{"cid": cidB, "prev_cid": cidA}), ""},
		{"the first avatar back", `[{"epoch":2,"version":5}]`, pub("n-7", 5, 2, 6, body{"cid": cidA, "prev_cid": cidB}), ""},
		{"the avatar removed", `[{"epoch":2,"version":6}]`, pub("n-8", 6, 2, 7, body{"prev_cid": cidA}), ""},
	}
	var got []vector
	for _, c := range cases {
		script(c.stored)
		if c.kring != "" {
			oh.Host.QueryResults = append(oh.Host.QueryResults, c.kring)
		}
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
	path := filepath.Join("..", "..", "tests", "vectors", "profile-publish-ops.json")
	if os.Getenv("WRITE_PROFILE_PUBLISH_VECTORS") == "1" {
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
		t.Fatal("profile.publish's statements changed: run tests/specs/profile-publish-sql against the new ones — " +
			"WRITE_PROFILE_PUBLISH_VECTORS=1 go test -count=1 -run TestPublish_vectors .")
	}
}
