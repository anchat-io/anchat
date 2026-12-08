//go:build !wasip1

// The exact statements an edit commits, as shared vectors
// (tests/vectors/message-edit-ops.json): this test fails when the code no
// longer produces them, and tests/specs/message-edit-sql.test.ts RUNS them
// against a real SQLite with db/schema.server.sql — the guard on a message
// deleted meanwhile, the version, the event and copies built from the row as
// written, an edit sent twice. Regenerate after a deliberate
// change: WRITE_MESSAGE_EDIT_VECTORS=1 go test -count=1 -run TestEdit_vectors .
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

func vectorCommit(t *testing.T, body string) json.RawMessage {
	t.Helper()
	edits()
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the vector's edit did not commit: %s", out)
	}
	writes := oh.WriteTxs(t)
	if len(writes) != 1 {
		t.Fatalf("one commit; got %d", len(writes))
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(writes[0]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

// deviceCommit is vectorCommit for an edit of m-1 from the session's device
// `did` (its standing bound to that session), with body `content` under the
// version `version`, decided at `base`.
func deviceCommit(t *testing.T, did, version, content string, base int) json.RawMessage {
	t.Helper()
	script(oh.NoRecord, strings.Replace(standingDevice, "did-test", did, 1), entitled)
	oh.Host.CallerDeviceID = did
	body := `{"message_id":"m-1","conversation_id":"c-1","edit_nonce":"` + version + `",` +
		`"encrypted_content":"` + content + `","encryption_version":4,"edited_at":"2026-10-31T12:00:00.000Z",` +
		`"sender_device_id":"ios-b","base_seq":` + strconv.Itoa(base) + `}`
	if out := oh.RunMain(t, main, body); !strings.Contains(out, `"ok":true`) {
		t.Fatalf("the vector's edit did not commit: %s", out)
	}
	writes := oh.WriteTxs(t)
	if len(writes) != 1 {
		t.Fatalf("one commit; got %d", len(writes))
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(writes[0]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

// ownerRead is the edit's read of its message's author, as a query op.
func ownerRead(t *testing.T) json.RawMessage {
	t.Helper()
	edits()
	oh.RunMain(t, main, edit)
	q := oh.Host.Queries[2]
	if !strings.Contains(q.Query, "AS read_only") {
		t.Fatalf("the third read is the author read; got %s", q.Query)
	}
	out, err := json.Marshal([]map[string]interface{}{
		{"kind": "query", "sql": q.Query, "args": json.RawMessage(q.Args)},
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestEdit_vectors(t *testing.T) {
	withMetadata := strings.Replace(edit, `"sender_device_id"`, `"metadata":"{\"mentions\":[]}","sender_device_id"`, 1)
	got := []sqlVector{
		{"edit m-1", vectorCommit(t, edit)},
		{"edit m-1 with metadata", vectorCommit(t, withMetadata)},
		// Two devices of the author editing m-1. The spec's m-1
		// stands at seq 5.
		{"A edits at base 5", deviceCommit(t, "did-A", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "A-TEXT", 5)},
		{"A edits again at base 5", deviceCommit(t, "did-A", "dddddddddddddddddddddddddddddddd", "A-AGAIN", 5)},
		{"B edits at base 5", deviceCommit(t, "did-B", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "B-TEXT", 5)},
		{"B edits at base 6", deviceCommit(t, "did-B", "cccccccccccccccccccccccccccccccc", "B-KNEW", 6)},
		// The read before the commit: the author of m-1, and whether this is a
		// read-only room the author is a member of and may not post in.
		{"the author read of m-1", ownerRead(t)},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "message-edit-ops.json")
	if os.Getenv("WRITE_MESSAGE_EDIT_VECTORS") == "1" {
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
		t.Fatal("the edit's statements changed: run tests/specs/message-edit-sql against the new ones — " +
			"WRITE_MESSAGE_EDIT_VECTORS=1 go test -count=1 -run TestEdit_vectors .")
	}
}
