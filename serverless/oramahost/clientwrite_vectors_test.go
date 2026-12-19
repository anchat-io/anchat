//go:build !wasip1

// The exact statements a client write commits and its owed copies deliver, as
// shared vectors (tests/vectors/client-write-ops.json): this test fails when
// the code no longer produces them, and tests/specs/client-write-sql.test.ts
// RUNS them against a real SQLite with db/schema.server.sql — a run sent
// twice, a guard that refuses, an id another row holds, a delivery run twice. Regenerate after a deliberate change:
// WRITE_CLIENT_WRITE_VECTORS=1 go test -run TestClientWrite_vectors .
package oramahost

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type sqlVector struct {
	Name string          `json:"name"`
	Ops  json.RawMessage `json:"ops"`
}

const vectorRequest = `{"conversation_id":"c1","nonce":"n1"}`

// vectorWrite opens the write the vectors commit: nothing recorded yet.
func vectorWrite(t *testing.T, op, caller, key string) ClientWrite {
	t.Helper()
	ResetHost()
	Host.QueryResults = []string{`{"rows":[]}`}
	Host.TxResults = []string{TxAuto}
	w, done := BeginWrite(op, caller, key, json.RawMessage(vectorRequest))
	if done {
		t.Fatalf("%s: a request never made answered at BeginWrite", op)
	}
	return w
}

func lastCommit(t *testing.T) json.RawMessage {
	t.Helper()
	if len(Host.TxOps) == 0 {
		t.Fatal("no commit")
	}
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(Host.TxOps[len(Host.TxOps)-1]), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Ops
}

func clientWriteVectors(t *testing.T) []sqlVector {
	var got []sqlVector
	add := func(name string) { got = append(got, sqlVector{name, lastCommit(t)}) }

	// An unguarded write: its change, its event, a copy to named feeds, to the
	// feeds of the members the commit finds, and a push trigger.
	w := vectorWrite(t, "test.rename", "U", "n1")
	home := "conversation/c1"
	owe := w.OweTo(home, Copy{Kind: CopyEvent, EventType: "conversation.updated",
		Data: map[string]interface{}{"conversation_id": "c1"}, IDs: map[string]string{"conversation_id": "c1"},
		Stamp: StampServerSeq}, []string{"user/A/feed", "user/B/feed", "user/A/feed"})
	owe = append(owe, w.OweToSelected(home, Copy{Kind: CopyEvent, EventType: "conversation.updated", Part: "members",
		Data: map[string]interface{}{"conversation_id": "c1"}, IDs: map[string]string{}, Stamp: StampServerSeq},
		Cond{`SELECT 'user/' || user_id || '/feed' AS topic FROM conversation_participants
		      WHERE conversation_id = ? AND left_at IS NULL`, []interface{}{"c1"}})...)
	owe = append(owe, w.OweTo(home, Copy{Kind: CopyPublish, EventType: "message.new",
		Data: map[string]interface{}{"conversation_id": "c1"}, Stamp: StampServerSeq}, []string{"messages:new"})...)
	CaptureAck(t, func() {
		w.Commit(Write{
			Home:   home,
			Change: []DBOp{Exec(`UPDATE conversations SET name = 'renamed' WHERE conversation_id = ?`, "c1")},
			Event: w.Event(home, "conversation.updated", map[string]interface{}{"conversation_id": "c1"},
				map[string]string{"conversation_id": "c1"}, StampServerSeq),
			Owe: owe,
		}, Done(map[string]interface{}{"conversation_id": "c1"}), Unguarded())
	})
	add("rename")

	// The same rename, a later request: its copies after the first's.
	w = vectorWrite(t, "test.rename", "U", "n1b")
	again := w.OweTo(home, Copy{Kind: CopyEvent, EventType: "conversation.updated",
		Data: map[string]interface{}{"conversation_id": "c1"}, IDs: map[string]string{"conversation_id": "c1"},
		Stamp: StampServerSeq}, []string{"user/A/feed"})
	CaptureAck(t, func() {
		w.Commit(Write{
			Home:   home,
			Change: []DBOp{Exec(`UPDATE conversations SET name = 'renamed again' WHERE conversation_id = ?`, "c1")},
			Event: w.Event(home, "conversation.updated", map[string]interface{}{"conversation_id": "c1"},
				map[string]string{"conversation_id": "c1"}, StampServerSeq),
			Owe: again,
		}, Done(map[string]interface{}{"conversation_id": "c1"}), Unguarded())
	})
	add("rename again")

	// A guarded write: it closes the conversation only while it is ACTIVE.
	w = vectorWrite(t, "test.close", "U", "n2")
	applied := w.Applied()
	CaptureAck(t, func() {
		w.Commit(Write{
			Home: home,
			Guard: Cond{`EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ? AND status = 'ACTIVE')`,
				[]interface{}{"c1"}},
			Change: []DBOp{Exec(`UPDATE conversations SET status = 'CLOSED' WHERE conversation_id = ? AND `+applied.SQL,
				append([]interface{}{"c1"}, applied.Args...)...)},
			Event: w.Event(home, "conversation.closed", map[string]interface{}{"conversation_id": "c1"}, nil, StampServerSeq),
			Owe: w.OweTo(home, Copy{Kind: CopyEvent, EventType: "conversation.closed",
				Data: map[string]interface{}{"conversation_id": "c1"}}, []string{"user/A/feed"}),
		}, Done(nil), Refused("CONFLICT", "not_active"))
	})
	add("close")

	// A create keyed on an id the client chose: a plain insert.
	w = vectorWrite(t, "test.create", "U", "n3")
	CaptureAck(t, func() {
		w.Commit(Write{
			Home: "conversation/c2",
			Change: []DBOp{Exec(`INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
			                     VALUES (?, 'GROUP', ?, 't', 't')`, "c2", "U")},
			Event: w.Event("conversation/c2", "conversation.created", map[string]interface{}{"conversation_id": "c2"}, nil, 0),
		}, Done(nil), Unguarded())
	})
	add("create c2")

	// An admission that carries the member into every room of the group, and
	// a departure that takes them out of every room — each in its own commit.
	w = vectorWrite(t, "test.admit", "U", "n4")
	applied = w.Applied()
	g1 := "conversation/g1"
	rooms := MirrorIntoRooms(w, "g1", "X", "2026-10-23T10:00:00.000Z")
	admit := Write{
		Home: g1,
		Guard: Cond{`EXISTS (SELECT 1 FROM conversation_participants
		             WHERE conversation_id = ? AND user_id = ? AND acceptance_status = 'PENDING')`,
			[]interface{}{"g1", "X"}},
		Change: append([]DBOp{Exec(`UPDATE conversation_participants
		                     SET acceptance_status = 'ACCEPTED', joined_at = ?, server_seq = `+SeqRefSQL()+`
		                     WHERE conversation_id = ? AND user_id = ? AND `+applied.SQL,
			append([]interface{}{"2026-10-23T10:00:00.000Z", g1, "g1", "X"}, applied.Args...)...)}, rooms.Change...),
		Event: w.EventFrom(g1, "participant.approved", ParticipantJSON("p"),
			`FROM conversation_participants p WHERE p.conversation_id = ? AND p.user_id = ?`,
			[]interface{}{"g1", "X"}, map[string]string{"conversation_id": "g1"}, 0),
		Owe: append(w.OweRows(g1, Copy{Kind: CopyEvent, EventType: "conversation.updated", Stamp: StampServerSeq},
			RowData{
				Topic: `'user/' || tu.user_id || '/feed'`,
				JSON:  ConversationSnapshotJSON("c"),
				From:  `FROM conversations c JOIN users tu ON tu.user_id = ? WHERE c.conversation_id = ?`,
				Args:  []interface{}{"X", "g1"},
			}), rooms.Owe...),
		Marks: rooms.Marks,
	}
	CaptureAck(t, func() { w.Commit(admit, Done(nil), Refused("CONFLICT", "not_pending")) })
	add("admit X")

	w = vectorWrite(t, "test.leave", "X", "n5")
	left := LeaveRooms(w, "g1", "X", "2026-10-23T11:00:00.000Z")
	leave := Write{
		Home:  g1,
		Marks: left.Marks,
		Change: append([]DBOp{Exec(`UPDATE conversation_participants SET left_at = ? WHERE conversation_id = ? AND user_id = ?`,
			"2026-10-23T11:00:00.000Z", "g1", "X")}, left.Change...),
		Event: w.Event(g1, "participant.removed", map[string]interface{}{"conversation_id": "g1", "user_id": "X"}, nil, StampServerSeq),
		Owe:   left.Owe,
	}
	CaptureAck(t, func() { w.Commit(leave, Done(nil), Unguarded()) })
	add("X leaves")

	// What "rename" sends after its commit, as DrainOwed claims it: the wakes
	// of the feeds its commit appended copies to, and its trigger.
	ResetHost()
	Host.QueryResults = []string{`{"rows":[
		{"part":"","topic":"user/A/feed","kind":"wake","event_type":"conversation.updated","data":"","ids":"{}"},
		{"part":"","topic":"user/B/feed","kind":"wake","event_type":"conversation.updated","data":"","ids":"{}"},
		{"part":"","topic":"messages:new","kind":"publish","event_type":"message.new","data":"{}","ids":"{}"}]}`}
	Host.TxResults = []string{TxAuto}
	if err := DrainOwed(RecordKey("test.rename", "U", "n1")); err != nil {
		t.Fatal(err)
	}
	var claims struct {
		Ops json.RawMessage `json:"ops"`
	}
	if len(Host.TxOps) != 1 {
		t.Fatalf("one claim commit; got %d", len(Host.TxOps))
	}
	if err := json.Unmarshal([]byte(Host.TxOps[0]), &claims); err != nil {
		t.Fatal(err)
	}
	got = append(got, sqlVector{"claim rename sends", claims.Ops})
	var drainRead []SQLCall
	for _, q := range Host.Queries {
		if strings.Contains(q.Query, "FROM fanout_owed") && strings.Contains(q.Query, "ORDER BY part != ") {
			drainRead = append(drainRead, q)
		}
	}
	if len(drainRead) != 1 {
		t.Fatalf("one read of what is owed; got %d", len(drainRead))
	}
	got = append(got, sqlVector{"read what is owed", callOps("query", drainRead[0])})

	// The sweep: the expiry, the selection of the changes due, and the back-off
	// of the one whose delivery failed.
	ResetHost()
	Host.QueryResults = []string{`{"rows":[{"change_key":"k1","stuck":0,"attempts":0}]}`, noJobsDue, oneOwed}
	Host.TxResults = []string{``}
	Host.RowsAffected = 1
	if _, failed, err := SweepOwed(30000, 25); err != nil || failed != 1 {
		t.Fatalf("one failed delivery; failed=%d err=%v", failed, err)
	}
	if len(Host.Executes) != 2 {
		t.Fatalf("the expiry and one back-off, never a give-up; got %v", Host.Executes)
	}
	got = append(got,
		sqlVector{"sweep expire", callOps("exec", Host.Executes[0])},
		sqlVector{"sweep select", callOps("query", Host.Queries[0])},
		sqlVector{"sweep select jobs", callOps("query", Host.Queries[1])},
		sqlVector{"sweep back off", callOps("exec", Host.Executes[1])})

	// A change that sent its share without failing: the attempt this run
	// counted (1, from the 0 it read) given back.
	ResetHost()
	rows := make([]string, 0, sweepChunks*owedChunk+1)
	for i := 0; i <= sweepChunks*owedChunk; i++ {
		rows = append(rows, `{"part":"","topic":"user/m-`+fmt.Sprint(i)+`/feed","kind":"wake","event_type":"x","data":"","ids":"{}"}`)
	}
	Host.QueryResults = []string{`{"rows":[{"change_key":"k1","stuck":0,"attempts":0}]}`, noJobsDue, `{"rows":[` + strings.Join(rows, ",") + `]}`}
	for i := 0; i < sweepChunks; i++ {
		Host.TxResults = append(Host.TxResults, TxAuto)
	}
	Host.RowsAffected = 1
	SweepOwed(30000, 25)
	var giveBack []SQLCall
	for _, e := range Host.Executes {
		if strings.Contains(e.Query, "SET attempts = MAX(attempts - 1, 0)") {
			giveBack = append(giveBack, e)
		}
	}
	// MUTATION: the attempt read given back instead of the one counted — it
	// matches no row, and a big group's change waits an hour between shares.
	if len(giveBack) != 1 || giveBack[0].Args != `["k1",1]` {
		t.Fatalf("the attempt this run counted given back; got %v", giveBack)
	}
	got = append(got, sqlVector{"sweep give back", callOps("exec", giveBack[0])})

	// The re-arm of erase marks that lost their job (rearm.go): its two reads,
	// and the inserts it owes for one clearing key and one owner.
	ResetHost()
	Host.QueryResults = []string{`{"rows":[{"k":"K"}]}`, `{"rows":[{"owner":"O"}]}`}
	Host.TxResults = []string{TxAuto, TxAuto}
	if _, _, err := RearmErasures(StartPrune("vectors")); err != nil {
		t.Fatal(err)
	}
	if len(Host.Queries) != 2 || len(Host.TxOps) != 2 {
		t.Fatalf("two reads and two commits; got %d / %d", len(Host.Queries), len(Host.TxOps))
	}
	got = append(got, sqlVector{"rearm read clearings", callOps("query", Host.Queries[0])},
		sqlVector{"rearm read releases", callOps("query", Host.Queries[1])})
	for i, name := range []string{"rearm owe clearing", "rearm owe release"} {
		var tx struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(Host.TxOps[i]), &tx); err != nil {
			t.Fatal(err)
		}
		got = append(got, sqlVector{name, tx.Ops})
	}
	return got
}

// callOps is one call the mock recorded, as a vector's ops.
func callOps(kind string, c SQLCall) json.RawMessage {
	args := json.RawMessage(c.Args)
	if c.Args == "" {
		args = json.RawMessage("[]")
	}
	out, _ := json.Marshal([]struct {
		Kind string          `json:"kind"`
		SQL  string          `json:"sql"`
		Args json.RawMessage `json:"args"`
	}{{kind, c.Query, args}})
	return out
}

func TestClientWrite_vectors(t *testing.T) {
	out, err := json.MarshalIndent(clientWriteVectors(t), "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "client-write-ops.json")
	if os.Getenv("WRITE_CLIENT_WRITE_VECTORS") == "1" {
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
		t.Fatal("the client write statements changed: run tests/specs/client-write-sql against the new ones — " +
			"WRITE_CLIENT_WRITE_VECTORS=1 go test -run TestClientWrite_vectors .")
	}
}
