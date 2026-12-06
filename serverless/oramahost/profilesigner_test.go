//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// A profile signed by a device that is not active (revoked afterwards,
// or listed and lapsed) carries what the reader judges it by — the signer's kept public keys and
// the links from the blob's roster version up; a signer the read did not answer (active), or
// one that is not the blob's, carries nothing. Which signers the read answers is its SQL's rule,
// RUN on SQLite by tests/specs/profile-signer-evidence-sql.test.ts (the vectors below).
func TestProfileSignerEvidence_onlyForAnInactiveSignerOfTheBlob(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`[{"user_id":"u1","device_id":"old-phone","suite":1,"ed25519_pub":"ED","x25519_pub":"X","mlkem_pub":"M"},` +
			`{"user_id":"u2","device_id":"someone-else","suite":1,"ed25519_pub":"E2","x25519_pub":"X2","mlkem_pub":"M2"}]`,
		`[{"roster_version":3,"roster_blob":"b3","account_sig":"s3","cosig":"c3"},{"roster_version":4,"roster_blob":"b4","account_sig":"s4","cosig":"c4"}]`,
	}
	out, ok := ProfileSignerEvidence(map[string]string{
		"u1": FakeProfileBlob("old-phone", 3),
		"u2": FakeProfileBlob("current-phone", 7),
		"u3": FakeProfileBlob("current-phone", 2),
	})
	if !ok {
		t.Fatal("the reads succeeded")
	}
	ev, has := out["u1"]
	if !has || ev["ed25519_pub"] != "ED" || ev["mlkem_pub"] != "M" || ev["device_id"] != "old-phone" {
		t.Fatalf("u1's revoked signer carries its keys; got %v", out)
	}
	if links, _ := ev["links"].([]map[string]interface{}); len(links) != 2 || links[0]["roster_version"] != int64(3) {
		t.Fatalf("the links from the blob's roster version up; got %v", ev["links"])
	}
	// MUTATION: evidence for a revoked device that is not the blob's signer.
	if _, has := out["u2"]; has {
		t.Fatalf("u2's blob is signed by another device than the kept keys': no evidence; got %v", out["u2"])
	}
	if len(Host.Queries) != 2 {
		t.Fatalf("one read of the inactive signers, one of u1's links; got %d", len(Host.Queries))
	}
	// MUTATION: the links read from the head instead of the blob's version — the reader cannot
	// reach the link it must judge the signer at.
	if !strings.Contains(Host.Queries[1].Args, `"u1",3`) || !strings.Contains(Host.Queries[1].Query, "roster_version >= ?") {
		t.Fatalf("u1's links from version 3; got %s %s", Host.Queries[1].Query, Host.Queries[1].Args)
	}
	if Host.Queries[0].Query != retiredSignerKeysSQL {
		t.Fatalf("the inactive signers' read; got %s", Host.Queries[0].Query)
	}
}

// The inactive signers' read, for tests/specs/profile-signer-evidence-sql.test.ts to run on a
// real SQLite. Regenerate after a deliberate change:
// WRITE_PROFILE_SIGNER_EVIDENCE_VECTORS=1 go test -count=1 -run TestProfileSignerEvidence_vectors .
func TestProfileSignerEvidence_vectors(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]string{{"kind": "query", "sql": retiredSignerKeysSQL}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := "../../tests/vectors/profile-signer-evidence-ops.json"
	if os.Getenv("WRITE_PROFILE_SIGNER_EVIDENCE_VECTORS") == "1" {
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
		t.Fatal("the inactive signers' read changed: run tests/specs/profile-signer-evidence-sql against it — " +
			"WRITE_PROFILE_SIGNER_EVIDENCE_VECTORS=1 go test -count=1 -run TestProfileSignerEvidence_vectors .")
	}
}

func TestProfileSignerEvidence_aFailedReadIsAnError(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{""}
	if _, ok := ProfileSignerEvidence(map[string]string{"u1": FakeProfileBlob("p", 1)}); ok {
		t.Fatal("a failed read is not 'no evidence'")
	}
}
