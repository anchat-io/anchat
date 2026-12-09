//go:build !wasip1

// room.create's commit as shared vectors (tests/vectors/room-create-ops.json),
// RUN against a real SQLite by tests/specs/room-create-sql.test.ts: the members
// the room is born with, each a MEMBER of it whatever the role in the group
// (the right is the group's), the room's own seq and
// the event behind it, the parent's seq on the room entity, the copies each
// member's feed is owed, and an id another row holds failing the commit at the
// change — executed, not only matched as text. Regenerate
// after a deliberate change:
// WRITE_ROOM_CREATE_VECTORS=1 go test -count=1 -run TestRoomCreate_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestRoomCreate_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	cases := []struct{ name, body string }{
		{"create room-1", roomBody},
		{"create a read-only room", strings.NewReplacer(`"room-1"`, `"room-4"`, `"room-conv"`, `"room-conv-4"`,
			`"name":"R"`, `"name":"R","posting_admins_only":1`).Replace(roomBody)},
		{"a conversation id another holds", strings.NewReplacer(`"room-1"`, `"room-2"`, `"room-conv"`, `"dm-1"`).Replace(roomBody)},
		{"a room id another holds", strings.NewReplacer(`"room-1"`, `"room-theirs"`, `"room-conv"`, `"room-conv-3"`).Replace(roomBody)},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.ClockMs = 1761213600000
		oh.Host.CallerJWT = "user-1"
		oh.Host.QueryResults = script(`[{"crypto_model":"archive"}]`)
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
	path := filepath.Join("..", "..", "tests", "vectors", "room-create-ops.json")
	if os.Getenv("WRITE_ROOM_CREATE_VECTORS") == "1" {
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
		t.Fatal("room.create's statements changed: run tests/specs/room-create-sql against the new ones — " +
			"WRITE_ROOM_CREATE_VECTORS=1 go test -count=1 -run TestRoomCreate_vectors .")
	}
}
