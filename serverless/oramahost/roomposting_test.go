//go:build !wasip1

// Who posts in a read-only room: the group's accepted, current owner and
// admins, never a member, and never refused as a non-member. The statements
// are EXECUTED on a real SQLite with db/schema.server.sql by
// tests/specs/room-posting-sql.test.ts (the vector below); these hold their
// shape.
package oramahost

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMayPostStands_readsTheGoverningGroupsRoleNeverTheRooms(t *testing.T) {
	c := MayPostStands("room-c", "user-1")

	// MUTATION: the room's own participant row read for the role — room rows
	// are always MEMBER, so the group's owner is shut out of their own room.
	if !strings.Contains(c.SQL, governedAdminSQL) {
		t.Fatalf("the right is the governing group's: %s", c.SQL)
	}
	if !strings.Contains(c.SQL, "posting_admins_only = 1") {
		t.Fatalf("only a room closed to members refuses: %s", c.SQL)
	}
	want := []interface{}{"room-c", "user-1", "room-c", "room-c"}
	if len(c.Args) != len(want) {
		t.Fatalf("args %v, want %v", c.Args, want)
	}
	for i := range want {
		if c.Args[i] != want[i] {
			t.Fatalf("args %v, want %v", c.Args, want)
		}
	}
}

func TestPostingRefusal_isItsOwnCodeNeverAuthForbidden(t *testing.T) {
	r := PostingRefusal("room-c", "user-1", Refused("CONFLICT", "something_else"))

	// MUTATION: refused AUTH_FORBIDDEN — a phone reads "you are no longer part
	// of this conversation", and with the participant's reason leaves the room.
	if strings.Contains(r.expr, "AUTH_FORBIDDEN") || strings.Contains(r.expr, ReasonNotAParticipant) {
		t.Fatalf("a read-only room is no membership refusal: %s", r.expr)
	}
	if !strings.Contains(r.expr, RefusalSQL(CodeRoomReadOnly, ReasonPostingAdminsOnly)) {
		t.Fatalf("refused ROOM_READ_ONLY by its reason: %s", r.expr)
	}
	if CodeRoomReadOnly != "ROOM_READ_ONLY" || ReasonPostingAdminsOnly != "posting_admins_only" {
		t.Fatal("the code and reason are the client's (RpcErrorCode, sendFailure)")
	}
}

func TestAckRoomReadOnly_answersTheCommitsRefusalNotRetryable(t *testing.T) {
	ResetHost()
	captureReplyID([]byte(`{"__reply_id":"req-1"}`))
	defer func() { wsReplyID = "" }()

	AckRoomReadOnly()

	if len(Host.Publishes) != 1 {
		t.Fatalf("one answer; got %d", len(Host.Publishes))
	}
	frame := Host.Publishes[0].Data
	// MUTATION: AckError in its place — the details carry no reason, and the
	// two paths of one refusal answer differently.
	for _, want := range []string{`"code":"ROOM_READ_ONLY"`, `"reason":"posting_admins_only"`, `"retryable":false`} {
		if !strings.Contains(frame, want) {
			t.Fatalf("want %s in %s", want, frame)
		}
	}
}

// The read and the refusal, for tests/specs/room-posting-sql to EXECUTE.
// WRITE_ROOM_POSTING_VECTOR=1 go test -run TestRoomPosting_vector .
func TestRoomPosting_vector(t *testing.T) {
	read := MayNotPostQuery("room-c", "user-1")
	may := MayPostStands("room-c", "user-1")
	refusal := PostingRefusal("room-c", "user-1", Refused("CONFLICT", "otherwise"))
	out, err := json.MarshalIndent([]map[string]interface{}{
		{"name": "may not post", "sql": read.SQL, "args": read.Args},
		{"name": "may post", "sql": `SELECT (` + may.SQL + `) AS ok`, "args": may.Args},
		{"name": "refusal", "sql": `SELECT ` + refusal.expr + ` AS answer`, "args": refusalArgs(refusal)},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "room-posting-ops.json")
	if os.Getenv("WRITE_ROOM_POSTING_VECTOR") == "1" {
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
		t.Fatal("the posting statements changed: WRITE_ROOM_POSTING_VECTOR=1 go test -run TestRoomPosting_vector .")
	}
}
