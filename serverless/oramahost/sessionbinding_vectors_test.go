//go:build !wasip1

// The binding an admission writes (AdmissionBindingOps) as shared vectors
// (tests/vectors/admission-binding-ops.json), RUN against a real SQLite by
// tests/specs/device-session-proof-sql.test.ts with the revocation's purge and
// device.sessions-owed: a device admitted and removed before it ever called
// device.bind is still owed its session's end, proved by both keys.
// The keys are fixed seeds — ios-carol's device key is the device-bind
// vectors' `vectorKey(2)`, its session `NewFakeSessionKey('N')` — so the
// signatures are the same on every run. Regenerate after a deliberate change:
// WRITE_ADMISSION_BINDING_VECTORS=1 go test -count=1 -run TestAdmissionBinding_vectors .
package oramahost

import (
	"crypto/ed25519"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The roster link whose row guards the admission in the vectors: version 2 of
// carol's chain, its signatures fixed bytes the spec stores the same way.
var admissionVectorLink = RosterLink{RosterVersion: 2, AccountSig: []byte("acct"), Cosig: []byte("cosig")}

func TestAdmissionBinding_vectors(t *testing.T) {
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = 2
	}
	key := ed25519.NewKeyFromSeed(seed)
	session := NewFakeSessionKey('N')
	ours, oursArgs := RosterRowIsOurs("carol", admissionVectorLink)
	ops := AdmissionBindingOps("carol", "ios-carol", session.Did, session.Proof("carol", "ios-carol", key), ours, oursArgs)
	type op struct {
		Kind string        `json:"kind"`
		SQL  string        `json:"sql"`
		Args []interface{} `json:"args"`
	}
	var got []op
	for _, o := range ops {
		var decoded op
		raw, _ := json.Marshal(o)
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatal(err)
		}
		got = append(got, decoded)
	}
	out, err := json.MarshalIndent([]struct {
		Name string `json:"name"`
		Ops  []op   `json:"ops"`
	}{{"admit ios-carol through did-n", got}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "admission-binding-ops.json")
	if os.Getenv("WRITE_ADMISSION_BINDING_VECTORS") == "1" {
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
		t.Fatal("the admission's binding statements changed: run tests/specs/device-session-proof-sql against the new ones — " +
			"WRITE_ADMISSION_BINDING_VECTORS=1 go test -count=1 -run TestAdmissionBinding_vectors .")
	}
}
