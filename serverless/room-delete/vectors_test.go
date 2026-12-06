//go:build !wasip1

// room.delete's commit as shared vectors (tests/vectors/room-delete-ops.json),
// RUN against a real SQLite by tests/specs/room-delete-sql.test.ts: the room
// gone, its conversation tombstoned, its members left and their exceptions
// ended, the guard on the room still being there, and the audience the commit
// selects — the parent's accepted members — executed, not only matched as text. Regenerate after a deliberate change:
// WRITE_ROOM_DELETE_VECTORS=1 go test -count=1 -run TestRoomDelete_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestRoomDelete_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	cases := []struct{ name, body string }{
		{"delete room-1", body},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.ClockMs = 1761213600000
		oh.Host.CallerJWT = "wallet-1"
		oh.Host.QueryResults = []string{finished, oh.NoRecord, room, `[{"role":"OWNER"}]`, oh.NothingOwed}
		oh.Host.TxResults = []string{oh.TxAuto}
		oh.RunMain(t, main, c.body)
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if len(oh.Host.TxOps) != 1 {
			t.Fatalf("%s: one commit, got %d", c.name, len(oh.Host.TxOps))
		}
		if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil {
			t.Fatalf("%s: decode: %v", c.name, err)
		}
		got = append(got, vector{c.name, batch.Ops})
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "room-delete-ops.json")
	if os.Getenv("WRITE_ROOM_DELETE_VECTORS") == "1" {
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
		t.Fatal("room.delete's statements changed: run tests/specs/room-delete-sql against the new ones — " +
			"WRITE_ROOM_DELETE_VECTORS=1 go test -count=1 -run TestRoomDelete_vectors .")
	}
}
