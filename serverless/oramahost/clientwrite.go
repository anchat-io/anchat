package oramahost

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// A CLIENT WRITE RUNS ONCE, HOWEVER OFTEN IT IS SENT.
//
// This file is the only implementation of that rule.
// The outbox sends a write until it is acknowledged, with the same request key
// every time, and Orama does no dedup: an answer lost on a closed socket runs
// the request again, and a client timeout can run it twice at once.
//
// A write is ONE commit holding, in this order:
//
//  1. the seq of its home topic, allocated where its guard holds;
//  2. its record — (op, caller, request key) as a digest, the request's own
//     digest, whether its guard held, that seq, and the answer — inserted with
//     no ON CONFLICT, before anything the write changes;
//  3. the conversations it changes at once, marked (Across);
//  4. the change itself;
//  5. its event on its home topic, at that seq;
//  6. one owed row (fanout_owed) for every other copy it must deliver;
//  7. the marked conversations' events, and the marks deleted;
//  8. a read of its record.
//
// A run that finds the record answers what it holds (and a request digest that
// differs is another request under the same key: CONFLICT). A run that raced
// the first past that check fails its whole commit on the record's key, reads
// the record, and answers the same. The owed rows are delivered after the
// commit (owed.go) — by this run, by any later run of the request, and by
// fanout-sweep — never by a retry acting on its request body again.
//
// A write is a value (Write), built where the function makes it, so the server
// SQL lint reads every statement it commits from the code (scripts/serversql:
// SQL is never read through a pointer).

// RequestKey joins the fields that make up one request's key — every field a
// retry of it acts on beyond its nonce — injectively: no two lists of fields
// give the same key, whatever the fields hold (a key
// joined on NUL let a field holding a NUL spell another request's key).
func RequestKey(parts ...string) string {
	var b strings.Builder
	for _, p := range parts {
		b.WriteString(strconv.Itoa(len(p)))
		b.WriteByte(':')
		b.WriteString(p)
	}
	return b.String()
}

// RecordKey is the record's key for `op` called by `caller` with the request's
// `key`: `<op>:<hex sha256 of RequestKey(caller, key)>`. The op is a name this
// code chooses, never the client; the rest is a digest, so no request key can
// spell another's. Exported for tests that assert what was recorded.
func RecordKey(op, caller, key string) string {
	sum := sha256.Sum256([]byte(RequestKey(caller, key)))
	return op + ":" + hex.EncodeToString(sum[:])
}

// RequestDigest is the digest a record holds of its request: sha256 of the
// request as the function decoded it, re-encoded — so a field the function
// does not read, or the order the client wrote them in, changes nothing.
func RequestDigest(request interface{}) (string, error) {
	body, err := json.Marshal(request)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:]), nil
}

// Answer is what a write answers: done with a result, or refused with a code.
// Stored in its record and given again, as it was, to every later run of the
// same request.
type Answer struct {
	// Never omitted: a write done with nothing to say is `{}`, not absent.
	Result map[string]interface{} `json:"result"`
	Error  *ErrDetail             `json:"error,omitempty"`
	// sql, when set, is the whole answer — `{"result": …}` or `{"error": …}` —
	// as a JSON expression the commit evaluates at its end, over the rows it
	// wrote (AnswerFrom); args are its own.
	sql  string
	args []interface{}
	// expr is the answer as the record's insert holds it, never empty: sql
	// when the commit builds it, else `?`, the answer bound as JSON text. Set
	// by every constructor, so the server SQL lint spells the insert with
	// one of them and never without (an empty sql spliced in read `ELSE END`).
	expr string
	// unguarded marks Unguarded: no refusal exists.
	unguarded bool
}

// AnswerFrom is a done answer the commit builds at its end from the rows it
// wrote — a JSON expression, `json_object('result', …)` or
// `json_object('error', …)` — for a write whose outcome only its commit knows
// (a block that may stand already, or be another's). Stored in the record and
// given again to every later run of the request, like any answer.
func AnswerFrom(sql string, args ...interface{}) Answer {
	return Answer{Result: map[string]interface{}{}, sql: sql, args: args, expr: sql}
}

// Done is the answer of a write that applied. Its home seq is added as
// `server_seq` when it has one.
func Done(result map[string]interface{}) Answer {
	if result == nil {
		result = map[string]interface{}{}
	}
	return Answer{Result: result, expr: `?`}
}

// RefusedFrom is a refusal the commit builds when its guard is read — a JSON
// expression over the state as it then stands, `json_object('result', NULL,
// 'error', …)` (RefusalSQL) — for a guard of several facts, each refused by
// its own name (two facts never share one answer).
func RefusedFrom(sql string, args ...interface{}) Answer {
	return Answer{sql: sql, args: args, expr: sql}
}

// Unguarded is the refusal of a write with no Guard: there is none, its
// change applying whenever its commit does. A guarded write that passes it is
// a bug, and Commit refuses to build it rather than store a refusal of
// nothing.
func Unguarded() Answer {
	return Answer{Result: map[string]interface{}{}, expr: `NULL`, unguarded: true}
}

// RefusalSQL is the stored shape of a refusal `code` for `reason`, as SQL — a
// branch of a RefusedFrom or an AnswerFrom. Never retryable.
func RefusalSQL(code, reason string) string {
	return `json_object('result', NULL, 'error', json_object('code', '` + code + `', 'message', '` + reason + `',
	          'retryable', json('false'), 'details', json_object('reason', '` + reason + `')))`
}

// Refused is the answer of a write its guard refused in its commit — never
// retryable: the same request meets the same refusal, and is answered it.
// A refused write that is done another way is answered Done instead.
func Refused(code, reason string) Answer {
	return Answer{Error: &ErrDetail{
		Code: code, Message: reason, Details: map[string]interface{}{"reason": reason},
	}, expr: `?`}
}

func (a Answer) give(deduped bool) {
	if a.Error != nil {
		AckErrorWithDetails(a.Error.Code, a.Error.Message, false, a.Error.Details)
		return
	}
	result := a.Result
	if deduped {
		result = make(map[string]interface{}, len(a.Result)+1)
		for k, v := range a.Result {
			result[k] = v
		}
		result["deduped"] = true
	}
	AckOk(result)
}

// Stamp names payload fields set, inside the commit, to the write's home seq.
type Stamp int

const (
	// StampServerSeq: `server_seq`, the entity's version on its home axis.
	StampServerSeq Stamp = 1 << iota
	// StampCreatedSeq: `created_seq`, where a message stands (migration 0067).
	StampCreatedSeq
)

// Event is the write's event on its home topic, at the seq its record holds:
// built by ClientWrite.Event or ClientWrite.EventFrom, woken after the commit
// with IDs.
type Event struct {
	Op   DBOp
	Type string
	IDs  map[string]string
}

// Write is one client write, built where the function makes it and committed
// whole by ClientWrite.Commit. Every statement in it is built where the
// function builds it — by Exec, or by a ClientWrite method called there — so
// the server SQL lint reads each one from the code; Commit only sets them in
// their order.
type Write struct {
	// The topic its event goes to and whose seq it answers with
	// (`server_seq`). "" for a write with no event.
	Home string
	// Where it applies: `Guard` holding when the commit starts, read once into
	// its record before anything changes. A refused write commits its record
	// and nothing else, and answers its refusal. SQL "" — no guard.
	Guard Cond
	// The conversations it changes at once, marked before anything changes
	// (ClientWrite.Across) — or within Change, where a set depends on what an
	// earlier statement of the change wrote. A helper's part (MirrorIntoRooms) is a Write whose
	// Marks, Change and Owe the function appends to its own lists — in plain
	// variables, which the server SQL lint follows.
	Marks []DBOp
	// The change itself, in order. A statement a guard must hold back carries
	// ClientWrite.Applied().
	Change []DBOp
	// Its event on the home topic.
	Event Event
	// Every other copy it owes (ClientWrite.Owe), and the marked
	// conversations' events (ClientWrite.Across).
	Owe []DBOp
	// Taken answers a constraint the change broke at Change[change] — a claim
	// whose refusal has a name of its own (a nonce spent already) — and
	// reports whether it answered; nil, or false, answers CONFLICT `taken`.
	// Nothing of the write was committed, its record neither: the same key may
	// be sent again, with what the refusal asked for.
	Taken func(change int) bool
}

// ClientWrite is one client write's identity: its record's key and its
// request's digest. Built only by BeginWrite.
type ClientWrite struct {
	op     string
	key    string
	digest string
}

// BeginWrite opens the write `op` that `caller` sends with request key `key`.
// `request` is the request as the function decoded it — every field it acts
// on — and is digested to tell this request from another sent under the same
// key. A function whose request carries a field that legitimately changes
// between sends passes the fields that do not.
//
// done=true when it has answered: the request was made already (its stored
// answer, after delivering what it still owes), the key is another request's
// (CONFLICT), it carried no key, or its record could not be read (retryable).
// Call it right after authentication, before any gate that reads state the
// write itself changes: a write that landed and is sent again is answered as
// done, never refused because what it deleted is gone.
func BeginWrite(op, caller, key string, request interface{}) (w ClientWrite, done bool) {
	openWrite = nil
	if caller == "" {
		// A programmer error: every client write authenticates first.
		LogError(op + ": BeginWrite with no caller")
		AckError("SERVER_ERROR", op+": write has no caller", false)
		return w, true
	}
	return beginRecorded(op, RecordKey(op, caller, key), key, request)
}

// BeginOperatorWrite is BeginWrite for a write the OPERATOR makes, which has no
// caller: an admin-only function (`internal: true`, run under the namespace's
// admin key) that changes what clients hold, such as a public group's takedown
// (group-takedown-admin). Everything else is a client
// write's: one commit, its record, its copies owed and drained, a retry under
// the same key answered as it was.
//
// Its record's key is OperatorRecordKey, which no account's can equal. It is
// for internal functions only: a function a client can reach never calls it,
// which TestOperatorWrite_onlyInInternalFunctions holds over every function's
// source and function.yaml.
func BeginOperatorWrite(op, key string, request interface{}) (w ClientWrite, done bool) {
	openWrite = nil
	return beginRecorded(op, OperatorRecordKey(op, key), key, request)
}

// OperatorRecordKey is the record's key of an operator write: RecordKey with no
// caller. A client write's caller is never empty (BeginWrite refuses one), and
// RequestKey is injective, so no account's key for any request equals it.
func OperatorRecordKey(op, key string) string { return RecordKey(op, "", key) }

// beginRecorded opens the write recorded under `recordKey`.
func beginRecorded(op, recordKey, key string, request interface{}) (w ClientWrite, done bool) {
	if key == "" {
		AckReason("VALIDATION_FAILED", "request_key_required", false, nil)
		return w, true
	}
	digest, err := RequestDigest(request)
	if err != nil {
		LogError(op + ": the request could not be digested: " + err.Error())
		AckError("SERVER_ERROR", op+": request could not be digested", false)
		return w, true
	}
	w = ClientWrite{op: op, key: recordKey, digest: digest}
	rec, found, ok := w.readRecord()
	if !ok {
		AckError("STORAGE_ERROR", "could not tell whether this write was already made", true)
		return w, true
	}
	if found {
		w.answerRecorded(rec)
		return w, true
	}
	opened := w
	openWrite = &opened
	return w, false
}

// openWrite is the write BeginWrite opened and Commit has not yet taken: while
// it is set, a refusal a gate gives first looks for the write's record
// (refuseOpenWrite). Two runs of one request overlap when a client times out
// on a slow first run: the second finds no record, the first commits, and the
// second's gates then read the state the first made — "not the owner" for the
// transfer it just made, "not a participant" of the chat it just left, "nonce
// spent" for the vanish it just signed. That refusal is the second run's view
// of its own success; the record says what happened. One place, so every gate
// — a function's own and every helper's — is covered.
var openWrite *ClientWrite

// rereading: refuseOpenWrite's read of the record is under way — said so the
// host mock can tell it from the function's own reads.
var rereading bool

// refuseOpenWrite answers a refusal given while a write is open from the
// write's record when one now stands (a run of the same request committed
// since this one looked). true when it answered. A record it could not read
// is "could not tell", retryable — never the refusal, which may be this
// request's own success.
func refuseOpenWrite() bool { return answerOpenWrite(true) }

// doneOpenWrite is refuseOpenWrite for an answer of "done already" a gate
// gives while the write is open (a call found ended, a request found
// accepted): a run of the same request that committed meanwhile is answered
// as its record says — its seq included — never with the gate's view of it.
// A record it could not read leaves the gate's answer: done either way.
func doneOpenWrite() bool { return answerOpenWrite(false) }

func answerOpenWrite(refusal bool) bool {
	if openWrite == nil {
		return false
	}
	w := *openWrite
	openWrite = nil
	rereading = true
	rec, found, ok := w.readRecord()
	rereading = false
	if !ok {
		if !refusal {
			return false
		}
		AckError("STORAGE_ERROR", "could not tell whether this write was already made", true)
		return true
	}
	if !found {
		return false
	}
	w.answerRecorded(rec)
	return true
}

// Key is the record's key: the change key of everything the write owes.
func (w ClientWrite) Key() string { return w.key }

// Applied is a condition for a statement of the change that must not run when
// the guard refused the write: it holds when this write's record says it
// applied. A write with no guard needs it nowhere.
func (w ClientWrite) Applied() Cond {
	return Cond{`EXISTS (SELECT 1 FROM idempotency_log WHERE key = ? AND applied = 1)`, []interface{}{w.key}}
}

type writeRecord struct {
	Digest    string `json:"request_digest"`
	Applied   int    `json:"applied"`
	ServerSeq uint64 `json:"server_seq"`
	Answer    string `json:"answer"`
}

const recordReadSQL = `SELECT request_digest, applied, server_seq, answer FROM idempotency_log WHERE key = ?`

// readRecord: found=false when the request was never made; ok=false when the
// read failed — "could not tell", never "not made".
func (w ClientWrite) readRecord() (rec writeRecord, found bool, ok bool) {
	var rows []writeRecord
	if err := DBQueryV2(recordReadSQL, []interface{}{w.key}, &rows); err != nil {
		LogError(w.op + ": record read failed: " + err.Error())
		return rec, false, false
	}
	if len(rows) == 0 {
		return rec, false, true
	}
	return rows[0], true, true
}

// answerRecorded answers a request whose record stands: CONFLICT for another
// request under the same key; otherwise what it owes delivered, and the
// answer it was first given.
func (w ClientWrite) answerRecorded(rec writeRecord) {
	if rec.Digest != w.digest {
		LogError(w.op + ": request key reused for a different request")
		AckReason("CONFLICT", "request_key_reused", false, nil)
		return
	}
	var a Answer
	if err := json.Unmarshal([]byte(rec.Answer), &a); err != nil || (a.Result == nil && a.Error == nil) {
		LogError(w.op + ": its record holds an unreadable answer")
		AckError("SERVER_ERROR", w.op+": recorded answer unreadable", false)
		return
	}
	if rec.Applied == 1 {
		// No jobs (deadline 0): an answer never waits on the storage network.
		if err := DrainOwedUpTo(w.key, 0, 0); err != nil && !errors.Is(err, errMoreOwed) {
			// The write is done either way; what it still owes is the sweep's.
			LogError(w.op + ": a run of a made write could not deliver what it owes: " + err.Error())
		}
	}
	a.give(true)
}

// Commit commits the write `s` — answering `done` when its guard held,
// `refused` when it did not — and delivers what it owes. It answers the
// client in every case. `refused` is a refusal (Refused), or a write that
// finds itself made another way answered as done (Done: a message deleted
// already); a write with a guard must say which.
//
// applied: THIS run's commit landed and its guard held — false on a refusal,
// a failure, or a run that lost the race to its own request (answered from
// the record). What a function does outside the database after a write (an
// unpin on the storage network) it does only when applied.
func (w ClientWrite) Commit(s Write, done, refused Answer) (applied bool) {
	// From here every answer is the commit's own, or its record's.
	openWrite = nil
	if done.Error != nil || refused.expr == "" || (s.Guard.SQL != "" && refused.unguarded) {
		LogError(w.op + ": Commit with a done answer that refuses, or a guard with no answer for its refusal")
		AckError("SERVER_ERROR", w.op+": inconsistent answers", false)
		return
	}
	if s.Event.Type != "" && s.Home == "" {
		LogError(w.op + ": an event with no home topic")
		AckError("SERVER_ERROR", w.op+": event without a home topic", false)
		return
	}
	ops, at, err := w.ops(s, done, refused)
	if err != nil {
		LogError(w.op + ": " + err.Error())
		AckError("SERVER_ERROR", w.op+": write could not be built", false)
		return
	}
	result, err := DBTransaction(ops)
	if err != nil {
		if ConstraintFailedAt(err, at.record) {
			// A run of the same request committed first: answer what it did.
			rec, found, ok := w.readRecord()
			if !ok || !found {
				AckError("STORAGE_ERROR", "could not read the write that committed first", true)
				return
			}
			w.answerRecorded(rec)
			return
		}
		if dbErr, isDB := err.(*DBError); isDB && dbErr.StatementCode == DBCodeConstraintViolation &&
			dbErr.FailedIndex >= at.stateFrom && dbErr.FailedIndex < at.stateTo {
			// The change broke a key another row holds — an id the client
			// chose that someone else's row has. Nothing was written. A
			// constraint anywhere else is this code's own fault, and is not
			// answered as the client's.
			LogError(w.op + ": " + dbErr.Error())
			if s.Taken != nil && s.Taken(dbErr.FailedIndex-at.stateFrom) {
				return
			}
			AckReason("CONFLICT", "taken", false, nil)
			return
		}
		AckDBError(w.op+": write failed", err)
		return
	}
	var rows []writeRecord
	if last := result.At(len(ops) - 1); len(last.Rows) == 1 {
		raw, _ := json.Marshal(last.Rows)
		_ = json.Unmarshal(raw, &rows)
	}
	if len(rows) != 1 || rows[0].Digest != w.digest {
		LogError(w.op + ": committed, but its record did not read back")
		AckError("STORAGE_ERROR", "the write committed and its record could not be read", true)
		return
	}
	rec := rows[0]
	var a Answer
	if err := json.Unmarshal([]byte(rec.Answer), &a); err != nil || (a.Result == nil && a.Error == nil) {
		LogError(w.op + ": committed with an unreadable answer")
		AckError("SERVER_ERROR", w.op+": recorded answer unreadable", false)
		return rec.Applied == 1
	}
	if rec.Applied != 1 {
		// Its refusal, as the commit recorded it — one built from the state
		// it was refused on (RefusedFrom) included.
		a.give(false)
		return
	}
	if s.Home != "" && rec.ServerSeq == 0 {
		LogError(w.op + ": applied with no seq on its record")
		AckError("STORAGE_ERROR", "failed to allocate server_seq", true)
		return
	}
	// No jobs (deadline 0): they are the sweep's, which has the time for a
	// storage call; the client's request has 30 s and the call can take 26.
	if err := DrainOwedUpTo(w.key, 0, 0); errors.Is(err, errMoreOwed) {
		LogInfo(w.op + ": committed; the rest of what it owes is the sweep's")
	} else if err != nil {
		LogError(w.op + ": committed; what it owes is left to the sweep: " + err.Error())
	}
	a.give(false)
	return true
}

// commitLayout locates the statements a failure is read against: the record's
// insert, and the change's own statements [stateFrom, stateTo).
type commitLayout struct{ record, stateFrom, stateTo int }

// ops builds the commit.
func (w ClientWrite) ops(s Write, done, refused Answer) ([]DBOp, commitLayout, error) {
	var at commitLayout
	guard, guardArgs := "1", []interface{}(nil)
	if s.Guard.SQL != "" {
		guard, guardArgs = "("+s.Guard.SQL+")", s.Guard.Args
	}
	ops := make([]DBOp, 0, len(s.Marks)+len(s.Change)+len(s.Owe)+8)
	if s.Home != "" {
		ops = append(ops, seqAllocWhereOps(s.Home, Cond{guard, guardArgs})...)
	}
	doneJSON, err := json.Marshal(done)
	if err != nil {
		return nil, at, fmt.Errorf("done answer: %w", err)
	}
	if refused.Error == nil && refused.Result == nil && refused.sql == "" {
		// Never stored: with no guard the record's CASE always takes the done
		// answer.
		refused = Refused("SERVER_ERROR", "no_refusal")
	}
	refusedSQL, refusedArgs := refusalExpr(refused)
	// The home seq, and the done answer carrying it, decided in the SQL: a
	// write with no home topic reads no seq (its topic '' has none), and its
	// answer is the done answer as given. One text however the write is made,
	// so the server SQL lint spells it once.
	args := []interface{}{w.key, w.op, w.digest}
	args = append(args, guardArgs...)
	args = append(args, guardArgs...)
	args = append(args, s.Home)
	args = append(args, guardArgs...)
	args = append(args, s.Home, string(doneJSON), string(doneJSON), s.Home)
	args = append(args, refusedArgs...)
	at.record = len(ops)
	ops = append(ops, Exec(
		`INSERT INTO idempotency_log
		   (key, op, request_digest, applied, server_seq, answer, created_at)
		 VALUES (?, ?, ?, `+guard+`,
		         CASE WHEN `+guard+` THEN `+SeqRefSQL()+` END,
		         CASE WHEN `+guard+` THEN
		              CASE WHEN ? = '' THEN ? ELSE json_set(?, '$.result.server_seq', `+SeqRefSQL()+`) END
		              ELSE `+refusedSQL+` END,
		         (unixepoch('now') * 1000))`,
		args...,
	))
	ops = append(ops, s.Marks...)
	at.stateFrom = len(ops)
	ops = append(ops, s.Change...)
	at.stateTo = len(ops)
	if s.Event.Type != "" {
		ops = append(ops, s.Event.Op)
	}
	ops = append(ops, s.Owe...)
	if s.Event.Type != "" {
		// The event's own topic's wake, owed with the rest: a run that stops
		// between the commit and the wake leaves it to a retry or the sweep,
		// never unsent.
		ops = append(ops, HomeWakeOp(w.key, s.Home, s.Event.Type, s.Event.IDs, w.Applied()))
	}
	// Every event copy owed, appended here: a topic's events stand in the
	// order of the commits that wrote them (owed.go). Whatever list a copy
	// came in, it is appended.
	ops = append(ops, AppendOwedEventsOps(w.key)...)
	if done.sql != "" {
		ops = append(ops, Exec(`UPDATE idempotency_log SET answer = `+done.sql+` WHERE key = ? AND applied = 1`,
			append(append([]interface{}{}, done.args...), w.key)...))
	}
	// Every commit: a set may be marked anywhere in the change (Across), and no
	// mark outlives the commit that made it.
	ops = append(ops, Exec(`DELETE FROM commit_marks WHERE key = ?`, w.key))
	ops = append(ops, Query(recordReadSQL, w.key))
	if len(ops) > MaxBatchOps {
		return nil, at, fmt.Errorf("a commit of %d statements, over the %d a commit holds", len(ops), MaxBatchOps)
	}
	return ops, at, nil
}

// Event is the write's event `eventType` on its home topic `home` (the same
// as the Write's) at the seq its record holds, `data` its payload, the
// fields `stamp` names set to that seq in the commit, `ids` on its wake.
func (w ClientWrite) Event(home, eventType string, data map[string]interface{}, ids map[string]string, stamp Stamp) Event {
	return Event{Op: eventOp(home, eventType, data, stamp, w.Applied()), Type: eventType, IDs: ids}
}

// EventFrom is Event whose payload the commit builds from the rows as it
// wrote them: `json` over the aliases of `from` ("FROM … WHERE …", selecting
// one row; its args `args`) — never read back after the commit.
func (w ClientWrite) EventFrom(home, eventType, json, from string, args []interface{}, ids map[string]string, stamp Stamp) Event {
	return Event{Op: eventFromOp(home, eventType, json, from, args, stamp, w.Applied()), Type: eventType, IDs: ids}
}

// refusalExpr is the refusal's SQL as the record's insert holds it: its own
// expression (RefusedFrom), or the stored answer bound as JSON text.
func refusalExpr(refused Answer) (string, []interface{}) {
	return refused.expr, refusalArgs(refused)
}

func refusalArgs(refused Answer) []interface{} {
	if refused.unguarded {
		return nil
	}
	if refused.sql != "" {
		return refused.args
	}
	body, _ := json.Marshal(refused)
	return []interface{}{string(body)}
}

// eventOp appends `eventType` to `topic` at the seq allocated just before it
// in the commit, only where `applied` holds, its stamped fields set to that
// seq.
func eventOp(topic, eventType string, data map[string]interface{}, stamp Stamp, applied Cond) DBOp {
	payload, _ := json.Marshal(data)
	body, bodyArgs := stampedExpr(`?`, []interface{}{string(payload)}, stamp, topic)
	args := append([]interface{}{topic, topic, eventType}, bodyArgs...)
	args = append(args, applied.Args...)
	return Exec(
		`INSERT INTO events (topic, seq, type, data, server_timestamp)
		 SELECT ?, `+SeqRefSQL()+`, ?, `+body+`, (unixepoch('now') * 1000)
		 WHERE `+applied.SQL,
		args...,
	)
}

// eventFromOp is eventOp with its payload built from rows. The payload is
// selected apart and the guard applied around it, so a `from` whose WHERE
// holds an OR cannot swallow the guard.
func eventFromOp(topic, eventType, json, from string, fromArgs []interface{}, stamp Stamp, applied Cond) DBOp {
	body, bodyArgs := stampedExpr(`t.data`, nil, stamp, topic)
	args := append([]interface{}{topic, topic, eventType}, bodyArgs...)
	args = append(args, fromArgs...)
	args = append(args, applied.Args...)
	return Exec(
		`INSERT INTO events (topic, seq, type, data, server_timestamp)
		 SELECT ?, `+SeqRefSQL()+`, ?, `+body+`, (unixepoch('now') * 1000)
		 FROM (SELECT `+json+` AS data `+from+`) t
		 WHERE `+applied.SQL,
		args...,
	)
}

// stampedExpr is the JSON expression `expr` (its args `exprArgs`) with the
// fields `stamp` names set to `topic`'s seq as this commit allocated it.
func stampedExpr(expr string, exprArgs []interface{}, stamp Stamp, topic string) (string, []interface{}) {
	args := append([]interface{}{}, exprArgs...)
	if stamp == 0 {
		return expr, args
	}
	sql := `json_set(` + expr
	if stamp&StampServerSeq != 0 {
		sql += `, '$.server_seq', ` + SeqRefSQL()
		args = append(args, topic)
	}
	if stamp&StampCreatedSeq != 0 {
		sql += `, '$.created_seq', ` + SeqRefSQL()
		args = append(args, topic)
	}
	return sql + `)`, args
}
