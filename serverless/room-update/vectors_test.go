//go:build !wasip1

// room.update's commit as shared vectors (tests/vectors/room-update-ops.json),
// RUN against a real SQLite by tests/specs/room-update-sql.test.ts: the edit
// of the named columns alone, the guard on the room still being there, the
// event and the copies built from the row as the commit wrote it, and the
// audience — the parent's accepted members — executed, not only matched as
// text. Regenerate after a deliberate change:
// WRITE_ROOM_UPDATE_VECTORS=1 go test -count=1 -run TestRoomUpdate_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	oh "anchat/serverless/oramahost"
)

func TestRoomUpdate_vectors(t *testing.T) {
	type vector struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}
	// The other admin's device (did-B, user-2's session) edits the room at base
	// 0 — before it had read anything of the group — and at base 41, having read the rename at 41: a stale edit of the same field, and edits of other fields.
	cases := []struct{ name, caller, device, body string }{
		{"rename room-1", "wallet-1", oh.TestSessionDeviceID, body},
		{"reorder room-1", "wallet-1", oh.TestSessionDeviceID, `{"room_id":"room-1","nonce":"n-2","changes":{"sort_order":3,"emoji":null},"base_seq":7}`},
		{"user-2 renames room-1 at base 0", "wallet-2", "did-B", `{"room_id":"room-1","nonce":"n-3","changes":{"name":"Hall"},"base_seq":0}`},
		{"user-2 renames room-1 at base 41", "wallet-2", "did-B", `{"room_id":"room-1","nonce":"n-4","changes":{"name":"Hall"},"base_seq":41}`},
		{"user-2 describes room-1 at base 0", "wallet-2", "did-B", `{"room_id":"room-1","nonce":"n-5","changes":{"description":"Quiet"},"base_seq":0}`},
		{"close room-1 to members", "wallet-1", oh.TestSessionDeviceID, `{"room_id":"room-1","nonce":"n-6","changes":{"posting_admins_only":true},"base_seq":7}`},
		{"open room-1 to members", "wallet-1", oh.TestSessionDeviceID, `{"room_id":"room-1","nonce":"n-7","changes":{"posting_admins_only":0},"base_seq":7}`},
	}
	var got []vector
	for _, c := range cases {
		oh.ResetHost()
		oh.Host.ClockMs = 1761213600000
		oh.Host.CallerJWT = c.caller
		oh.Host.CallerDeviceID = c.device
		caller := finished
		if c.caller == "wallet-2" {
			caller = `[{"user_id":"user-2","is_active":1}]`
		}
		oh.Host.QueryResults = []string{caller, oh.NoRecord, room, `[{"role":"ADMIN"}]`, oh.NothingOwed}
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
	// The read a refusal before the commit carries the room back with (a
	// caller who is no admin of the group): a query, run on its own.
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-2"
	oh.Host.CallerDeviceID = "did-B"
	oh.Host.QueryResults = []string{`[{"user_id":"user-2","is_active":1}]`, oh.NoRecord, room, `[]`, `[]`}
	oh.RunMain(t, main, `{"room_id":"room-1","nonce":"n-8","changes":{"posting_admins_only":true},"base_seq":7}`)
	if len(oh.Host.Queries) != 5 {
		t.Fatalf("the refusal reads the room once; got %d reads", len(oh.Host.Queries))
	}
	read := oh.Host.Queries[4]
	readOps, _ := json.Marshal([]map[string]interface{}{{"kind": "query", "sql": read.Query, "args": json.RawMessage(read.Args)}})
	got = append(got, vector{"the refusal's room read for user-2", readOps})
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "room-update-ops.json")
	if os.Getenv("WRITE_ROOM_UPDATE_VECTORS") == "1" {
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
		t.Fatal("room.update's statements changed: run tests/specs/room-update-sql against the new ones — " +
			"WRITE_ROOM_UPDATE_VECTORS=1 go test -count=1 -run TestRoomUpdate_vectors .")
	}
}
