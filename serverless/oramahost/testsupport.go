//go:build !wasip1

package oramahost

// Test support for function tests, which each live in their own `package main`
// module and would otherwise copy these helpers into every one of them.

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"testing"
)

// RunMain feeds body to a function's main on stdin and returns the ack it wrote.
func RunMain(t *testing.T, main func(), body string) string {
	t.Helper()
	inR, inW, err := os.Pipe()
	if err != nil {
		t.Fatalf("stdin pipe: %v", err)
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	defer inR.Close()
	defer outR.Close()
	origIn, origOut := os.Stdin, os.Stdout
	os.Stdin, os.Stdout = inR, outW
	defer func() { os.Stdin, os.Stdout = origIn, origOut }()
	// Written on its own goroutine: a request larger than the pipe (64 KiB) would
	// block the writer for ever, with main not yet reading. A fan-out at its bound
	// is hundreds of KiB.
	wrote := make(chan error, 1)
	go func() {
		_, err := io.WriteString(inW, body)
		inW.Close()
		wrote <- err
	}()
	// Read on its own goroutine too: an answer larger than the pipe (a page of
	// deposits) would block main's write for ever, with nothing yet reading.
	type ack struct {
		raw []byte
		err error
	}
	read := make(chan ack, 1)
	go func() {
		raw, err := io.ReadAll(outR)
		read <- ack{raw, err}
	}()
	main()
	if err := <-wrote; err != nil {
		t.Fatalf("write request: %v", err)
	}
	outW.Close()
	got := <-read
	if got.err != nil {
		t.Fatalf("read ack: %v", got.err)
	}
	return string(got.raw)
}

// TxOp is one statement of a transaction a function sent to the host.
type TxOp struct {
	SQL  string        `json:"sql"`
	Args []interface{} `json:"args"`
}

// CommitWith returns the first transaction holding a statement for every
// fragment, and fails the test when none does — statements that must commit
// together are checked together.
func CommitWith(t *testing.T, fragments ...string) []TxOp {
	t.Helper()
	for _, raw := range Host.TxOps {
		var batch struct {
			Ops []TxOp `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			t.Fatalf("decode transaction: %v", err)
		}
		if holdsAll(batch.Ops, fragments) {
			return batch.Ops
		}
	}
	t.Fatalf("no single transaction holds all of %q; transactions were %v", fragments, Host.TxOps)
	return nil
}

func holdsAll(ops []TxOp, fragments []string) bool {
	for _, f := range fragments {
		found := false
		for _, op := range ops {
			found = found || strings.Contains(op.SQL, f)
		}
		if !found {
			return false
		}
	}
	return true
}

// ArgsOf renders the args of every statement containing fragment, in order —
// "[[conv-1 user-1]]" for one statement scoped to that member.
func ArgsOf(ops []TxOp, fragment string) string {
	var out []string
	for _, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			out = append(out, fmt.Sprint(op.Args))
		}
	}
	return fmt.Sprint(out)
}

// SQLOf is the SQL of the first statement containing fragment, or "".
func SQLOf(ops []TxOp, fragment string) string {
	for _, op := range ops {
		if strings.Contains(op.SQL, fragment) {
			return op.SQL
		}
	}
	return ""
}

// StorageTokenExchanged marks the storage JWT as already exchanged for the rest
// of the test, so the scripted http_fetch answers are the unpins' alone (the
// exchange is a call of its own, once a run).
func StorageTokenExchanged(t *testing.T) {
	t.Helper()
	cachedStorageJwt = "jwt"
	t.Cleanup(func() { cachedStorageJwt = "" })
}

// Executed reports whether any single statement contained fragment.
func Executed(fragment string) bool {
	for _, e := range Host.Executes {
		if strings.Contains(e.Query, fragment) {
			return true
		}
	}
	return false
}

// HeldIsAdminRead holds that the function under test asked IsAdmin about
// `conversationID` for `userID`: one read of IsAdminSQL — the
// statement tests/specs/is-admin-sql executes on real rows — with exactly the
// user and that conversation as its arguments, so the right is read from the
// conversation's governing row by the one helper and by nothing the function
// wrote itself.
func HeldIsAdminRead(t *testing.T, userID, conversationID string) {
	t.Helper()
	want, _ := json.Marshal([]string{userID, conversationID, conversationID})
	n := 0
	for _, q := range Host.Queries {
		if q.Query != IsAdminSQL {
			continue
		}
		n++
		if q.Args != string(want) {
			t.Fatalf("the admin read is for the user and the conversation, twice: want %s, got %s", want, q.Args)
		}
	}
	if n != 1 {
		t.Fatalf("one read of IsAdminSQL; got %d among %v", n, Host.Queries)
	}
}

// WriteTxs is every host call of Host.TxOps that writes. The mock records read
// batches there too (rawDBQueryBatch) — the group state guard's read among
// them — so "nothing was written" is asked of this, not of len(Host.TxOps).
func WriteTxs(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, raw := range Host.TxOps {
		var batch struct {
			Ops []TxOp `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			t.Fatalf("decode transaction: %v", err)
		}
		for _, op := range batch.Ops {
			if !strings.HasPrefix(strings.ToUpper(strings.TrimSpace(op.SQL)), "SELECT") {
				out = append(out, raw)
				break
			}
		}
	}
	return out
}

// AssertRowSeqStamped checks, in one commit's statements, that the participant
// write containing `fragment` records `server_seq` from `convTopic`'s seq, and
// that the commit allocated that seq BEFORE it.
func AssertRowSeqStamped(t *testing.T, ops []TxOp, fragment, convTopic string) {
	t.Helper()
	alloc, write := -1, -1
	for i, op := range ops {
		// One topic's bump (SeqAllocOps), or several in one (SeqAllocOpsMany).
		if alloc < 0 && strings.Contains(op.SQL, "UPDATE event_seq SET next_seq = next_seq + 1") {
			for _, a := range op.Args {
				if a == convTopic {
					alloc = i
				}
			}
		}
		if write < 0 && strings.Contains(op.SQL, fragment) {
			write = i
			if !recordsRowSeq(op.SQL) {
				t.Fatalf("the write must record the conversation seq: %s", op.SQL)
			}
			found := false
			for _, a := range op.Args {
				found = found || a == convTopic
			}
			if !found {
				t.Fatalf("the seq recorded must be %s's; args %v", convTopic, op.Args)
			}
		}
	}
	if alloc < 0 || write < 0 || alloc > write {
		t.Fatalf("%s's seq must be allocated before the write in the same commit; alloc %d write %d", convTopic, alloc, write)
	}
}

// recordsRowSeq: the statement sets server_seq to RowSeqSQL — an UPDATE (or an
// upsert's DO UPDATE) by `server_seq = `, an INSERT by the VALUES entry in
// server_seq's own column position. Another column read from the same seq
// (join_seq) does not count.
func recordsRowSeq(sql string) bool {
	if strings.Contains(sql, "server_seq = "+RowSeqSQL()) || recordsRowSeqFromSelect(sql) {
		return true
	}
	open := strings.Index(sql, "(")
	values := strings.Index(sql, "VALUES")
	if !strings.HasPrefix(strings.TrimSpace(sql), "INSERT") || open < 0 || values < open {
		return false
	}
	cols := topLevelSplit(sql[open+1 : strings.LastIndex(sql[:values], ")")])
	rest := sql[values+len("VALUES"):]
	vopen := strings.Index(rest, "(")
	if vopen < 0 {
		return false
	}
	depth, end := 0, -1
	for i := vopen; i < len(rest) && end < 0; i++ {
		switch rest[i] {
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				end = i
			}
		}
	}
	if end < 0 {
		return false
	}
	vals := topLevelSplit(rest[vopen+1 : end])
	for i, c := range cols {
		if strings.TrimSpace(c) == "server_seq" {
			return i < len(vals) && strings.TrimSpace(vals[i]) == RowSeqSQL()
		}
	}
	return false
}

func topLevelSplit(list string) []string {
	var out []string
	depth, start := 0, 0
	for i, r := range list {
		switch r {
		case '(':
			depth++
		case ')':
			depth--
		case ',':
			if depth == 0 {
				out = append(out, list[start:i])
				start = i + 1
			}
		}
	}
	return append(out, list[start:])
}

// NoRecord answers a client write's record read: the request was never made.
const NoRecord = `{"rows":[]}`

// NothingOwed answers the read of what a made write still owes: nothing.
const NothingOwed = `{"rows":[]}`

// RecordedRow answers a client write's record read with the record of
// `request`, as the function decodes it: applied at `seq` with `answer` (an
// Answer as JSON), or refused with it.
func RecordedRow(t *testing.T, request interface{}, applied bool, seq uint64, answer string) string {
	t.Helper()
	digest, err := RequestDigest(request)
	if err != nil {
		t.Fatal(err)
	}
	a := 0
	var s interface{}
	if applied {
		a, s = 1, seq
	}
	row, err := json.Marshal(map[string]interface{}{"rows": []map[string]interface{}{{
		"request_digest": digest, "applied": a, "server_seq": s, "answer": answer,
	}}})
	if err != nil {
		t.Fatal(err)
	}
	return string(row)
}

// HomeWakeOwed: the commit `ops` owes `topic`, where it appended its own
// event, that event's wake (HomeWakeOp) — sent after it by the change, a retry
// or the sweep, never published directly.
func HomeWakeOwed(ops []TxOp, topic string) bool {
	for _, op := range ops {
		if strings.Contains(op.SQL, "SELECT ?, ?, ?, 'wake'") && len(op.Args) >= 3 &&
			fmt.Sprint(op.Args[1]) == HomePart && fmt.Sprint(op.Args[2]) == topic {
			return true
		}
	}
	return false
}

// TierChangedOwed reports whether `ops` owe the announcement of a change of
// `subject`'s tier (tierchanged.go): one owed copy of
// `user.tier_changed` naming the subject alone — never a tier — to the feeds of
// every account the subject is related to, selected by the reverse relation and
// bound to the subject twice.
func TierChangedOwed(ops []TxOp, subject string) bool {
	for _, op := range ops {
		if !strings.Contains(op.SQL, "INSERT INTO fanout_owed") || !strings.Contains(op.SQL, "SELECT ? AS user_id") {
			continue
		}
		args := fmt.Sprint(op.Args)
		if strings.Contains(args, TierChangedEvent) && strings.Contains(args, `{"user_id":"`+subject+`"}`) &&
			(strings.Contains(args, " "+subject+" "+subject+" ") || strings.HasSuffix(args, " "+subject+" "+subject+"]")) &&
			!strings.Contains(args, "tier\":") {
			return true
		}
	}
	return false
}

// DecidedBy checks a client write's commit `ops` as a decision (decisions.go): its record's guard asks state_decisions whether
// another decider decided one of `fields` of (`kind`, `entity`) on `topic`
// above `base`, and its change records this decider — the scripted session's
// device — as the last decision on each of them. `fields` nil for a value with
// one. An empty string when it holds, else what is wrong.
func DecidedBy(ops []TxOp, caller, topic, kind, entity string, fields []string, base uint64) string {
	if len(fields) == 0 {
		fields = []string{""}
	}
	want, _ := json.Marshal(fields)
	record := ""
	for _, op := range ops {
		if strings.HasPrefix(strings.TrimSpace(op.SQL), "INSERT INTO idempotency_log") {
			record = op.SQL + fmt.Sprint(op.Args)
		}
	}
	if !strings.Contains(record, "FROM state_decisions") {
		return "the record's guard does not read state_decisions"
	}
	staleArgs := fmt.Sprint([]interface{}{topic, kind, entity, string(want), base, caller, Host.CallerDeviceID})
	if !strings.Contains(record, strings.Trim(staleArgs, "[]")) {
		return "the guard is not this decision's (" + staleArgs + "): " + record
	}
	recorded := ArgsOf(ops, "INSERT INTO state_decisions")
	wantRecord := strings.Trim(fmt.Sprint([]interface{}{topic, kind, entity, caller, Host.CallerDeviceID, topic, string(want)}), "[]")
	if !strings.Contains(recorded, wantRecord) {
		return "the change does not record this decision (" + wantRecord + "): " + recorded
	}
	return ""
}

// JoinRequestEventOnAdminsTopic reports whether the commit `ops` owes the request
// event `eventType` to the group's ADMINS' topic (OweJoinRequestEvent):
// an owed copy built from the row, whose topic is GroupAdminsTopicSQL and whose
// payload is stamped with the conversation's seq. It returns the statement's SQL
// for further checks, "" when none.
func JoinRequestEventOnAdminsTopic(ops []TxOp, eventType string) string {
	for _, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") &&
			strings.Contains(op.SQL, GroupAdminsTopicSQL("p")+" AS topic") &&
			len(op.Args) >= 3 && fmt.Sprint(op.Args[1]) == CopyEvent && fmt.Sprint(op.Args[2]) == eventType {
			return op.SQL
		}
	}
	return ""
}

// EventOnConversation names the first statement of `ops` that puts an event of
// type `eventType` on a conversation's topic — the write's own home event, a
// copy, or a wake — or "" when none does (a join request is
// admins-only data, and every member syncs the conversation's topic).
func EventOnConversation(ops []TxOp, eventType string) string {
	for _, op := range ops {
		if !strings.Contains(op.SQL, "INSERT INTO events") && !strings.Contains(op.SQL, "INSERT INTO fanout_owed") {
			continue
		}
		typed := strings.Contains(op.SQL, "'"+eventType+"'")
		for _, a := range op.Args {
			typed = typed || fmt.Sprint(a) == eventType
		}
		if !typed {
			continue
		}
		args := fmt.Sprint(op.Args)
		toConversation := strings.Contains(op.SQL, "'conversation/' ||") && strings.Contains(op.SQL, "AS topic")
		for _, a := range op.Args {
			toConversation = toConversation || strings.HasPrefix(fmt.Sprint(a), "conversation/") &&
				(strings.Contains(op.SQL, "INSERT INTO events") || strings.Contains(op.SQL, "'wake'") ||
					strings.Contains(op.SQL, "column1 AS topic"))
		}
		if toConversation {
			return op.SQL + " " + args
		}
	}
	return ""
}

// HomeEventWakeOwedWhereAppended: the commit `ops` owes `topic` its home event's
// wake only where the event was appended (HomeEventWhereAppended) — and never the
// unconditional HomeWakeOp beside it.
func HomeEventWakeOwedWhereAppended(ops []TxOp, topic string) bool {
	found := false
	for _, op := range ops {
		if strings.Contains(op.SQL, "SELECT ?, ?, ?, 'wake'") && len(op.Args) >= 3 && fmt.Sprint(op.Args[2]) == topic {
			return false
		}
		if strings.Contains(op.SQL, "INSERT INTO fanout_owed") &&
			strings.Contains(op.SQL, "SELECT ? AS topic WHERE EXISTS (SELECT 1 FROM events WHERE topic = ? AND seq = ") &&
			len(op.Args) >= 3 && fmt.Sprint(op.Args[1]) == HomePart && fmt.Sprint(op.Args[2]) == CopyWake &&
			strings.Contains(fmt.Sprint(op.Args), topic) {
			found = true
		}
	}
	return found
}

// CommitVector writes (env var set to "1") or holds (otherwise) the statement
// vector of one commit: the first transaction holding every fragment, exactly
// as the function sent it, as `[{"name": name, "ops": [...]}]` in the file at
// path. A jest spec runs those statements against a real SQLite with the
// server schema; this keeps the file the code's own, failing the moment the
// code sends something else.
func CommitVector(t *testing.T, path, env, name string, fragments ...string) {
	t.Helper()
	var ops json.RawMessage
	for _, raw := range Host.TxOps {
		var batch struct {
			Ops json.RawMessage `json:"ops"`
		}
		if err := json.Unmarshal([]byte(raw), &batch); err != nil {
			t.Fatalf("decode transaction: %v", err)
		}
		var decoded []TxOp
		if err := json.Unmarshal(batch.Ops, &decoded); err != nil {
			t.Fatalf("decode transaction ops: %v", err)
		}
		if holdsAll(decoded, fragments) {
			ops = batch.Ops
			break
		}
	}
	if ops == nil {
		t.Fatalf("no single transaction holds all of %q; transactions were %v", fragments, Host.TxOps)
	}
	got, err := json.MarshalIndent([]struct {
		Name string          `json:"name"`
		Ops  json.RawMessage `json:"ops"`
	}{{name, ops}}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if os.Getenv(env) == "1" {
		if err := os.WriteFile(path, append(got, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	if string(want) != string(got)+"\n" {
		t.Fatalf("the statements of %s changed: rewrite %s with %s=1 go test -count=1 -run %s .",
			name, path, env, t.Name())
	}
}
