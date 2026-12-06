//go:build !wasip1

// The wake a new want owes each holder account it signals, and the note that keeps it one. The statements are written as shared vectors
// (tests/vectors/archive-want-wake-ops.json) that tests/specs/archive-want-wake-sql RUNS
// against db/schema.server.sql. Regenerate after a deliberate change:
// WRITE_ARCHIVE_WANT_WAKE_VECTORS=1 go test -run TestArchiveWantWake_vectors .
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestArchiveWantWakeOps_oweThenNotePerHolder(t *testing.T) {
	ops := ArchiveWantWakeOps(ArchiveWant{ConversationID: "c", DeviceID: "d", Caller: "u1", NowMs: 5}, []string{"u1", "u2"})
	// MUTATION: the note before the owed row — the owed row's condition reads the note
	// just written and owes nothing, ever.
	// The asker's own account (u1, the caller) carries the sibling condition; an author does not.
	if len(ops) != 4 || ops[0].SQL != ArchiveWantOweOwnSQL || ops[1].SQL != ArchiveWantMarkOwnSQL ||
		ops[2].SQL != ArchiveWantOweSQL || ops[3].SQL != ArchiveWantMarkSQL {
		t.Fatalf("per holder: the owed row, then its note; got %d statements", len(ops))
	}
	if ops[0].Args[0] != ArchiveWantChangeKey("u1") || ops[2].Args[0] != ArchiveWantChangeKey("u2") ||
		ops[0].Args[1] != ArchiveWantedTopic {
		t.Fatalf("each holder its own change, to the trigger topic; got %v %v", ops[0].Args[:2], ops[2].Args[0])
	}
	res := DBTransactionResult{Results: []DBOpResult{{RowsAffected: 0}, {}, {RowsAffected: 1}, {}}}
	if got := ArchiveWantOwed(res, 0, []string{"u1", "u2"}); len(got) != 1 || got[0] != "u2" {
		t.Fatalf("only the holder whose wake was owed; got %v", got)
	}
}

type archiveWantWakeVector struct {
	Name string `json:"name"`
	Ops  []DBOp `json:"ops"`
}

func TestArchiveWantWake_vectors(t *testing.T) {
	want := ArchiveWant{ConversationID: "g-1", DeviceID: "pixel", Caller: "asker", NowMs: 1000}
	got := []archiveWantWakeVector{
		{"charge news", ArchiveWantSignalSpendOps("asker", 1000, false, "g-1", "pixel")},
		{"charge receipt", ArchiveWantSignalSpendOps("asker", 1000, true, "g-1", "pixel")},
		{"wakes", ArchiveWantWakeOps(want, []string{"asker", "author"})},
		{"wakes later", ArchiveWantWakeOps(ArchiveWant{ConversationID: "g-1", DeviceID: "pixel", Caller: "asker",
			NowMs: 1000 + ArchiveWantRewakeMs + 1}, []string{"asker", "author"})},
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "archive-want-wake-ops.json")
	if os.Getenv("WRITE_ARCHIVE_WANT_WAKE_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	read, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(read) != string(out)+"\n" {
		t.Fatal("the want wake's statements changed: run tests/specs/archive-want-wake-sql against the new ones — " +
			"WRITE_ARCHIVE_WANT_WAKE_VECTORS=1 go test -run TestArchiveWantWake_vectors .")
	}
}
