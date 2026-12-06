//go:build !wasip1

// device.sessions-owed's read as a shared vector
// (tests/vectors/device-sessions-owed-ops.json), RUN against a real SQLite by
// tests/specs/device-session-proof-sql.test.ts after the bind and the
// revocation's purge: each removed device's session not ended yet, with its
// binding signature and the keys the purge kept, or none. Regenerate after a deliberate change:
// WRITE_DEVICE_SESSIONS_OWED_VECTORS=1 go test -count=1 -run TestSessionsOwed_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestSessionsOwed_vectors(t *testing.T) {
	asking(standing, `[]`)
	oh.RunMain(t, main, `{"device_id":"ios-carol"}`)
	var read *oh.SQLCall
	for i, c := range oh.Host.Queries {
		if strings.Contains(c.Query, "FROM device_session_bindings") {
			read = &oh.Host.Queries[i]
		}
	}
	if read == nil {
		t.Fatal("no read of the sessions owed")
	}
	var args []interface{}
	if err := json.Unmarshal([]byte(read.Args), &args); err != nil {
		t.Fatalf("decode args: %v", err)
	}
	type op struct {
		Kind string        `json:"kind"`
		SQL  string        `json:"sql"`
		Args []interface{} `json:"args"`
	}
	got := []struct {
		Name string `json:"name"`
		Ops  []op   `json:"ops"`
	}{{"carol's sessions owed", []op{{"query", read.Query, args}}}}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "device-sessions-owed-ops.json")
	if os.Getenv("WRITE_DEVICE_SESSIONS_OWED_VECTORS") == "1" {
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
		t.Fatal("device.sessions-owed's read changed: run tests/specs/device-session-proof-sql against the new one — " +
			"WRITE_DEVICE_SESSIONS_OWED_VECTORS=1 go test -count=1 -run TestSessionsOwed_vectors .")
	}
}
