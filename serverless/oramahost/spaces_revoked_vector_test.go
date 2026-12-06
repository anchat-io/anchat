//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The seats statement, as the code sends it, for
// tests/specs/revoked-seats-sql.test.ts to EXECUTE against a real SQLite
// (tests/vectors/revoked-seats-ops.json): text cannot show which seats a
// SELECT returns among a user's devices, another user's seat of the same
// device id, a seat already left and a Space that ended. Fails when the
// statement changes and the vector was not written again —
// WRITE_REVOKED_SEATS_VECTORS=1 go test -run TestFreeRevokedSeats_bug908_vector .
func TestFreeRevokedSeats_bug908_vector(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{rows(`[]`)}
	if _, _, err := FreeRevokedSeats("U"); err != nil {
		t.Fatal(err)
	}
	var args []interface{}
	if err := json.Unmarshal([]byte(Host.Queries[0].Args), &args); err != nil {
		t.Fatal(err)
	}
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"kind": "query", "sql": Host.Queries[0].Query, "args": args},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "revoked-seats-ops.json")
	if os.Getenv("WRITE_REVOKED_SEATS_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vector: %v", err)
	}
	if string(want) != string(out)+"\n" {
		t.Fatal("the removed devices' seats statement changed: run tests/specs/revoked-seats-sql against the new one — " +
			"WRITE_REVOKED_SEATS_VECTORS=1 go test -run TestFreeRevokedSeats_bug908_vector .")
	}
}
