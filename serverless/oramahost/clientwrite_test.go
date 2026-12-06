//go:build !wasip1

// A client write runs once, however often it is sent. The builder's SQL is executed against a real
// SQLite in tests/specs/client-write-sql.test.ts; these hold what it decides
// from what the host answers.
//
// RULE FOR THIS FILE: every case traces to that contract.
package oramahost

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

type testRequest struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

var req1 = testRequest{ID: "c1", Name: "renamed"}

func begin(t *testing.T) ClientWrite {
	t.Helper()
	w, done := BeginWrite("test.rename", "U", "n1", req1)
	if done {
		t.Fatalf("a request never made answered at BeginWrite: %v", Host.Logs)
	}
	return w
}

// CaptureAck is the answer `f` gives.
func CaptureAck(t *testing.T, f func()) string {
	t.Helper()
	return RunMain(t, f, "")
}

// failedAt is a commit the host rolled back at statement `i`, with the code it
// gave that statement.
func failedAt(i int, code string) string {
	results := make([]map[string]interface{}, i+1)
	for j := range results {
		results[j] = map[string]interface{}{"kind": "exec"}
	}
	results[i] = map[string]interface{}{"kind": "exec", "error": "constraint failed", "code": code}
	out, _ := json.Marshal(map[string]interface{}{"committed": false, "failed_index": i, "results": results})
	return string(out)
}

func renameWrite(w ClientWrite) Write {
	return Write{
		Home:   "conversation/c1",
		Change: []DBOp{Exec(`UPDATE conversations SET name = ? WHERE conversation_id = ?`, "renamed", "c1")},
		Event: w.Event("conversation/c1", "conversation.updated",
			map[string]interface{}{"conversation_id": "c1"}, nil, StampServerSeq),
	}
}

func TestClientWrite_aRequestWithNoKeyIsRefused(t *testing.T) {
	ResetHost()
	ack := CaptureAck(t, func() {
		if _, done := BeginWrite("test.rename", "U", "", req1); !done {
			t.Fatal("a request with no key goes no further")
		}
	})
	// MUTATION: an empty key accepted — every send of the request shares the
	// key "", and the second is answered as the first's success.
	if !strings.Contains(ack, "request_key_required") || len(Host.Queries) != 0 {
		t.Fatalf("refused before any read, got %s", ack)
	}
}

func TestClientWrite_aKeyIsTheCallersAndTheOpsAlone(t *testing.T) {
	// MUTATION: the caller left out of the record key — another account's
	// request under the same nonce is answered with this one's record.
	if RecordKey("op", "U", "n") == RecordKey("op", "V", "n") || RecordKey("op", "U", "n") == RecordKey("op2", "U", "n") {
		t.Fatal("one record key per op, caller and request key")
	}
	// MUTATION: the parts joined on a separator a part may hold.
	if RequestKey("a\x00b", "c") == RequestKey("a", "b\x00c") || RequestKey("ab", "c") == RequestKey("a", "bc") {
		t.Fatal("no two lists of fields give one request key")
	}
}

func TestClientWrite_aRunThatLostTheRaceToItsRecordAnswersTheWinners(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord,
		RecordedRow(t, req1, true, 4, `{"result":{"server_seq":4}}`), NothingOwed}
	w := begin(t)
	// The record's insert is the third statement: after the home seq's two.
	Host.TxResults = []string{failedAt(2, "CONSTRAINT_VIOLATION")}

	ack := CaptureAck(t, func() { w.Commit(renameWrite(w), Done(nil), Unguarded()) })

	// MUTATION: the overlap answered as a failure — the client retries a write
	// that is done, or marks it failed.
	if !strings.Contains(ack, `"ok":true`) || !strings.Contains(ack, `"server_seq":4`) || !strings.Contains(ack, `"deduped":true`) {
		t.Fatalf("the run that lost answers what the winner recorded, got %s", ack)
	}
	if len(Host.Publishes) != 0 {
		t.Fatalf("it wakes nobody — the winner did; publishes %v", Host.Publishes)
	}
}

func TestClientWrite_aKeyAnotherRowHoldsInTheChangeIsAConflict(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	w := begin(t)
	Host.TxResults = []string{failedAt(3, "CONSTRAINT_VIOLATION")}

	ack := CaptureAck(t, func() { w.Commit(renameWrite(w), Done(nil), Unguarded()) })

	// MUTATION: the change's constraint answered as storage trouble — the
	// client retries an id someone else holds, eight times.
	if !strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, `"taken"`) || !strings.Contains(ack, `"retryable":false`) {
		t.Fatalf("an id another row holds is refused CONFLICT, got %s", ack)
	}
}

func TestClientWrite_aConstraintOutsideTheChangeIsThisCodesFault(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	w := begin(t)
	// The event's insert: after the change.
	Host.TxResults = []string{failedAt(4, "CONSTRAINT_VIOLATION")}

	ack := CaptureAck(t, func() { w.Commit(renameWrite(w), Done(nil), Unguarded()) })

	// MUTATION: the change's bounds dropped — a seq collision on the events
	// log reads to the client as an id it chose being taken.
	if strings.Contains(ack, `"CONFLICT"`) || !strings.Contains(ack, `"ok":false`) {
		t.Fatalf("never answered as the client's conflict, got %s", ack)
	}
}

func TestClientWrite_aGuardThatRefusedAnswersItsRefusalAndAnnouncesNothing(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	w := begin(t)
	s := renameWrite(w)
	s.Guard = Cond{`EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ?)`, []interface{}{"c1"}}
	s.Owe = w.OweTo(s.Home, Copy{Kind: CopyEvent, EventType: "conversation.updated"}, []string{"user/A/feed"})
	Host.TxResults = []string{TxAutoRefused}

	ack := CaptureAck(t, func() { w.Commit(s, Done(nil), Refused("NOT_FOUND", "no_conversation")) })

	if !strings.Contains(ack, `"NOT_FOUND"`) || !strings.Contains(ack, "no_conversation") {
		t.Fatalf("the refusal, as recorded, got %s", ack)
	}
	// MUTATION: the record's applied flag not read — the refused write wakes
	// its topic and delivers its copies.
	if len(Host.Publishes) != 0 || len(Host.TxOps) != 1 {
		t.Fatalf("no wake and no delivery for a refused write; publishes %v tx %d", Host.Publishes, len(Host.TxOps))
	}
}

func TestClientWrite_aGuardWithNoRefusalIsNotBuilt(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	w := begin(t)
	s := renameWrite(w)
	s.Guard = Cond{`1`, nil}

	ack := CaptureAck(t, func() { w.Commit(s, Done(nil), Unguarded()) })

	if !strings.Contains(ack, "SERVER_ERROR") || len(Host.TxOps) != 0 {
		t.Fatalf("a guard whose refusal is unsaid is a bug, refused before the commit; got %s", ack)
	}
}

func TestClientWrite_aCommitOverWhatACommitHoldsIsNotSent(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	w := begin(t)
	s := renameWrite(w)
	for i := 0; i < 100; i++ {
		s.Change = append(s.Change, Exec(`UPDATE conversations SET name = ? WHERE conversation_id = ?`, "x", "c1"))
	}

	ack := CaptureAck(t, func() { w.Commit(s, Done(nil), Unguarded()) })

	// MUTATION: the bound removed — the host refuses it TOO_MANY_STATEMENTS
	// after the client waited, on every retry.
	if !strings.Contains(ack, "SERVER_ERROR") || len(Host.TxOps) != 0 {
		t.Fatalf("refused here, never sent; got %s", ack)
	}
}

func TestClientWrite_aMadeWriteDeliversWhatItStillOwesBeforeAnswering(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		RecordedRow(t, req1, true, 4, `{"result":{"server_seq":4}}`),
		`{"rows":[{"part":"","topic":"user/A/feed","kind":"wake","event_type":"x","data":"","ids":"{}"}]}`,
	}
	Host.TxResults = []string{TxAuto}

	ack := CaptureAck(t, func() {
		if _, done := BeginWrite("test.rename", "U", "n1", req1); !done {
			t.Fatal("a made request is answered at BeginWrite")
		}
	})

	// MUTATION: the drain removed — a wake whose send failed waits for the
	// sweep though the client is right here retrying.
	CommitWith(t, "DELETE FROM fanout_owed")
	if len(Host.Publishes) != 1 || !strings.Contains(Host.Publishes[0].Data, `"topic":"user/A/feed"`) {
		t.Fatalf("the wake still owed is sent; got %v", Host.Publishes)
	}
	if !strings.Contains(ack, `"server_seq":4`) {
		t.Fatalf("answered as it was, got %s", ack)
	}
}

func TestClientWrite_aRefusedWriteSentAgainIsRefusedAgainAndDeliversNothing(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{RecordedRow(t, req1, false, 0,
		`{"error":{"code":"NOT_FOUND","message":"no_conversation","retryable":false,"details":{"reason":"no_conversation"}}}`)}

	ack := CaptureAck(t, func() { BeginWrite("test.rename", "U", "n1", req1) })

	if !strings.Contains(ack, `"NOT_FOUND"`) || len(Host.Queries) != 1 {
		t.Fatalf("the same refusal, and nothing read of what it owes; got %s, queries %d", ack, len(Host.Queries))
	}
}

func TestClientWrite_aGuardThatRefusedMayAnswerDoneAndStillAnnouncesNothing(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	w := begin(t)
	s := renameWrite(w)
	s.Guard = Cond{`EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ?)`, []interface{}{"c1"}}
	Host.TxResults = []string{TxAutoRefused}

	ack := CaptureAck(t, func() {
		w.Commit(s, Done(map[string]interface{}{"x": 1}), Done(map[string]interface{}{"already": true}))
	})

	// MUTATION: a refusal answered with the done answer — "deleted already"
	// told as "deleted now", at a seq it never had.
	if !strings.Contains(ack, `"already":true`) || strings.Contains(ack, `"x"`) || len(Host.Publishes) != 0 {
		t.Fatalf("the refused write's own answer, and no wake; got %s, publishes %v", ack, Host.Publishes)
	}
}

func TestClientWrite_aClaimTheChangeLostIsAnsweredByTheFunctionAndRecordsNothing(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	w := begin(t)
	s := renameWrite(w)
	s.Change = append([]DBOp{Exec(`INSERT INTO vanish_nonces (user_id, nonce, used_at_ms) VALUES (?, ?, 0)`, "u", "n")}, s.Change...)
	asked := -1
	s.Taken = func(change int) bool {
		asked = change
		AckReason("AUTH_FORBIDDEN", "nonce_reused", false, nil)
		return true
	}
	// The claim is the change's first statement: after the home seq's two and
	// the record.
	Host.TxResults = []string{failedAt(3, "CONSTRAINT_VIOLATION")}

	ack := CaptureAck(t, func() { w.Commit(s, Done(nil), Unguarded()) })

	// MUTATION: the change's index passed as the commit's — the function
	// reads another statement's refusal.
	if asked != 0 || !strings.Contains(ack, "nonce_reused") || strings.Contains(ack, `"taken"`) {
		t.Fatalf("the function answers the claim it lost, by its place in the change; asked %d, got %s", asked, ack)
	}
}

func TestDrainOwed_aBudgetDeliversItsShareAndSaysMoreIsOwed(t *testing.T) {
	ResetHost()
	rows := make([]string, 0, 250)
	for i := 0; i < 250; i++ {
		rows = append(rows, `{"part":"","topic":"user/`+fmt.Sprintf("u%03d", i)+`/feed","kind":"wake","event_type":"x","data":"","ids":"{}"}`)
	}
	Host.QueryResults = []string{`{"rows":[` + strings.Join(rows, ",") + `]}`}
	Host.TxResults = []string{TxAuto, TxAuto, TxAuto}

	err := DrainOwedUpTo("k", 2, 0)

	// MUTATION: the budget ignored — a write waking every peer of a vanish
	// holds its client past its timeout.
	if err == nil || !strings.Contains(err.Error(), "more owed") {
		t.Fatalf("a drain stopped at its budget says more is owed, got %v", err)
	}
	if len(Host.TxOps) != 2 {
		t.Fatalf("two chunks of claims, the rest the sweep's; got %d commits", len(Host.TxOps))
	}
}

func TestDrainOwed_anEventRowPastItsCommitIsSaidNeverSentAsAWake(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`{"rows":[{"part":"","topic":"user/A/feed","kind":"event","event_type":"x","data":"{}","ids":"{}"}]}`}

	if err := DrainOwed("k"); err != nil {
		t.Fatal(err)
	}
	if len(Host.TxOps) != 0 || len(Host.Publishes) != 0 || !loggedSaying("outlived its commit") {
		t.Fatalf("this code's fault, said; tx=%d publishes=%v logs=%v", len(Host.TxOps), Host.Publishes, Host.Logs)
	}
}

func TestClientWrite_theCommitAppendsEveryCopyItOwesAndLeavesItsRowAsAWake(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	w := begin(t)
	Host.TxResults = []string{TxAuto}

	s := renameWrite(w)
	s.Owe = w.OweTo("conversation/c1", Copy{Kind: CopyEvent, EventType: "conversation.updated",
		Data: map[string]interface{}{"conversation_id": "c1"}, Stamp: StampServerSeq}, []string{"user/A/feed"})
	CaptureAck(t, func() { w.Commit(s, Done(nil), Unguarded()) })

	// MUTATION: the copies appended after the commit — a copy late on its
	// topic lands behind a newer change to the same entity, and undoes it.
	ops := CommitWith(t, "INSERT INTO fanout_owed", "FROM fanout_owed o JOIN event_seq s",
		"UPDATE fanout_owed SET kind = 'wake'", "INSERT INTO idempotency_log")
	owe, appendAt, wakeAt := -1, -1, -1
	for i, op := range ops {
		switch {
		case strings.Contains(op.SQL, "INSERT INTO fanout_owed") && owe < 0:
			owe = i
		case strings.Contains(op.SQL, "FROM fanout_owed o JOIN event_seq s"):
			appendAt = i
		case strings.Contains(op.SQL, "UPDATE fanout_owed SET kind = 'wake'"):
			wakeAt = i
		}
	}
	if !(owe < appendAt && appendAt < wakeAt) {
		t.Fatalf("owed, then appended, then left as wakes, in one commit; at %d %d %d", owe, appendAt, wakeAt)
	}
}

func TestClientWrite_aRetryableFailureWhileOpenDoesNotLookAgain(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	begin(t)

	ack := CaptureAck(t, func() { AckError("STORAGE_ERROR", "could not read x", true) })

	if !strings.Contains(ack, `"STORAGE_ERROR"`) || len(Host.RecordRereads) != 0 {
		t.Fatalf("a retryable failure is sent as it is; got %s rereads=%d", ack, len(Host.RecordRereads))
	}
}

func TestClientWrite_aRefusalWhoseSecondLookFailsCannotTell(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	begin(t)
	Host.RecordLanded = `not json`

	ack := CaptureAck(t, func() { AckError("AUTH_FORBIDDEN", "not yours", false) })

	// MUTATION: a record it could not read taken for "none" — the refusal
	// given for what may be this request's own success.
	if !strings.Contains(ack, `"STORAGE_ERROR"`) || !strings.Contains(ack, `"retryable":true`) {
		t.Fatalf("could not tell, retryable; got %s", ack)
	}
}

func TestClientWrite_aRefusalAfterTheCommitIsTheCommitsOwn(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{NoRecord}
	w := begin(t)
	Host.TxResults = []string{TxAutoRefused}
	s := renameWrite(w)
	s.Guard = Cond{`EXISTS (SELECT 1 FROM conversations WHERE conversation_id = ?)`, []interface{}{"c1"}}

	ack := CaptureAck(t, func() { w.Commit(s, Done(nil), Refused("NOT_FOUND", "gone")) })

	// MUTATION: Commit leaving the write open — its stored refusal looks for
	// a record again.
	if !strings.Contains(ack, `"NOT_FOUND"`) || len(Host.RecordRereads) != 0 {
		t.Fatalf("the commit's refusal is given as recorded; got %s rereads=%d", ack, len(Host.RecordRereads))
	}
}
