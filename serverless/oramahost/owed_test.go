//go:build !wasip1

// What a committed change owes is delivered once, and never lost: by the
// change, by any later run of it, and — when neither comes — by the sweep.
//
// RULE FOR THIS FILE: every case traces to that contract. The delivery SQL is
// executed in tests/specs/client-write-sql.test.ts.
package oramahost

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

const oneOwed = `{"rows":[{"part":"","topic":"user/m-1/feed","kind":"wake","event_type":"x","data":"","ids":"{}"}]}`

// saidAtError: something logged at error says `fragment`.
func saidAtError(fragment string) bool {
	for _, l := range Host.ErrorLogs {
		if strings.Contains(l, fragment) {
			return true
		}
	}
	return false
}

func loggedSaying(fragment string) bool {
	for _, l := range Host.Logs {
		if strings.Contains(l, fragment) {
			return true
		}
	}
	return false
}

func TestSweepOwed_deliversWhatIsOwedLongestAndCarriesOnPastAFailure(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1 // every attempt this run reads is its to count
	Host.QueryResults = []string{
		`{"rows":[{"change_key":"k1","stuck":0},{"change_key":"k2","stuck":0}]}`, noJobsDue,
		oneOwed, oneOwed,
	}
	// k1's delivery fails; k2's lands.
	Host.TxResults = []string{``, TxAuto}

	drained, failed, err := SweepOwed(30000, 25)

	// MUTATION: the loop stopping at the first failure — one stuck change
	// holds every other back.
	if err != nil || drained != 1 || failed != 1 {
		t.Fatalf("one failed, the other delivered; drained=%d failed=%d err=%v", drained, failed, err)
	}
	// MUTATION: the attempt counted only after a failure returned — a run
	// its timeout kills mid-send never backs the change off, and it is first
	// in line for every run after.
	var counted []string
	for _, e := range Host.Executes {
		if strings.Contains(e.Query, "SET attempts = attempts + 1") {
			counted = append(counted, e.Args)
		}
	}
	if strings.Join(counted, " ") != `["k1",0] ["k2",0]` {
		t.Fatalf("each change's attempt is counted before it is made; got %v", counted)
	}
}

func TestSweepOwed_aChangeThatSentItsShareIsGivenItsAttemptBack(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1 // every attempt this run reads is its to count
	rows := make([]string, 0, sweepChunks*owedChunk+1)
	for i := 0; i < sweepChunks*owedChunk+1; i++ {
		rows = append(rows, `{"part":"","topic":"user/m-`+string(rune('a'+i%26))+string(rune('a'+(i/26)%26))+string(rune('a'+i/676))+
			`/feed","kind":"wake","event_type":"x","data":"","ids":"{}"}`)
	}
	Host.QueryResults = []string{`{"rows":[{"change_key":"k1","stuck":0}]}`, noJobsDue, `{"rows":[` + strings.Join(rows, ",") + `]}`}
	for i := 0; i < sweepChunks; i++ {
		Host.TxResults = append(Host.TxResults, TxAuto)
	}

	SweepOwed(30000, 25)

	// MUTATION: no give-back — a vanish waking thousands is backed off an
	// hour between shares though nothing of it failed.
	if !Executed("SET attempts = MAX(attempts - 1, 0), next_attempt_at = (unixepoch('now') * 1000)") {
		t.Fatalf("its attempt given back; executes %v", Host.Executes)
	}
}

func TestDeliverClaims_aChangeOwingAWakeARoomClaimsThemInChunks(t *testing.T) {
	ResetHost()
	rows := make([]string, 0, 120)
	for i := 0; i < 120; i++ {
		rows = append(rows, `{"part":"rooms-joined","topic":"conversation/room-`+strings.Repeat("x", i/26)+
			string(rune('a'+i%26))+`","kind":"wake","event_type":"conversation.created","data":"{}","ids":"{}"}`)
	}
	Host.QueryResults = []string{`{"rows":[` + strings.Join(rows, ",") + `]}`}
	Host.TxResults = []string{TxAuto, TxAuto, TxAuto}

	// MUTATION: every claim in one transaction — 121 statements, refused by
	// Orama on every run, and the room wakes never sent.
	if err := DrainOwed("k"); err != nil {
		t.Fatal(err)
	}
	if len(Host.TxOps) != 2 {
		t.Fatalf("120 claims in two chunks of at most %d; got %d transactions", owedChunk, len(Host.TxOps))
	}
	for i, raw := range Host.TxOps {
		if n := strings.Count(raw, `"kind":`); n > MaxBatchOps {
			t.Fatalf("transaction %d holds %d statements", i, n)
		}
	}
}

func TestDBTransaction_moreStatementsThanATransactionHoldsAreRefusedUnsent(t *testing.T) {
	ResetHost()
	ops := make([]DBOp, MaxBatchOps+1)
	for i := range ops {
		ops[i] = Exec(`DELETE FROM fanout_owed WHERE change_key = ?`, "k")
	}

	// MUTATION: the limit unchecked — the builder that broke it is found only
	// on a live namespace.
	if _, err := DBTransaction(ops); err == nil || len(Host.TxOps) != 0 {
		t.Fatalf("refused before it is sent; err=%v sent=%d", err, len(Host.TxOps))
	}
}

func TestSweepOwed_whatItCouldNotReadIsAnError(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1 // every attempt this run reads is its to count
	Host.QueryResults = []string{``}

	// MUTATION: a failed read taken for "nothing owed".
	if _, _, err := SweepOwed(30000, 25); err == nil {
		t.Fatal("a read it could not make is an error, never an empty run")
	}
}

func TestSweepOwed_aChangeStuckForAnHourIsSaidLoudly(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1 // every attempt this run reads is its to count
	Host.QueryResults = []string{`{"rows":[{"change_key":"k1","stuck":1}]}`, noJobsDue, ``}

	_, failed, _ := SweepOwed(30000, 25)

	// MUTATION: the stuck change said at info, where no alert reads it.
	if failed != 1 || !saidAtError("STUCK over an hour") {
		t.Fatalf("a change stuck an hour is said; failed=%d logs %v", failed, Host.Logs)
	}
}

func TestSweepOwed_dropsWhatTheEventsLogNoLongerKeepsAndSaysSo(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1 // every attempt this run reads is its to count
	Host.ExecuteResults = []string{`{"rows_affected":3}`}
	Host.QueryResults = []string{`{"rows":[]}`, noJobsDue}

	if _, _, err := SweepOwed(30000, 25); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the retention drop removed — the table keeps a vanished
	// account's id longer than the log it copies.
	if !Executed("DELETE FROM fanout_owed WHERE kind != 'job' AND armed_at < (unixepoch('now', '-7 days') * 1000)") ||
		!loggedSaying("dropped 3 wakes and triggers") {
		t.Fatalf("wakes past the events log's retention are dropped, and said; logs %v", Host.Logs)
	}
}

func TestSweepOwed_aChangeOwingMoreThanARunDeliversItsShareAndCountsAsDrained(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1 // every attempt this run reads is its to count
	rows := make([]string, 0, sweepChunks*owedChunk+1)
	for i := 0; i < sweepChunks*owedChunk+1; i++ {
		rows = append(rows, `{"part":"","topic":"user/m-`+strings.Repeat("x", i%7)+string(rune('a'+i%26))+string(rune('a'+(i/26)%26))+string(rune('a'+i/676))+
			`/feed","kind":"wake","event_type":"x","data":"","ids":"{}"}`)
	}
	Host.QueryResults = []string{`{"rows":[{"change_key":"k1","stuck":0}]}`, noJobsDue, `{"rows":[` + strings.Join(rows, ",") + `]}`}
	for i := 0; i < sweepChunks; i++ {
		Host.TxResults = append(Host.TxResults, TxAuto)
	}

	drained, failed, err := SweepOwed(30000, 25)

	// MUTATION: the budget ignored — a vanish owing thousands of wakes runs
	// the sweep past its time, holding every other change back.
	if err != nil || drained != 1 || failed != 0 || len(Host.TxOps) != sweepChunks {
		t.Fatalf("its share delivered, the rest for the next run; drained=%d failed=%d err=%v commits=%d",
			drained, failed, err, len(Host.TxOps))
	}
}

func TestDrainOwed_aFailingJobHoldsBackNoWake(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`{"rows":[
		{"part":"QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ","topic":"job","kind":"job","event_type":"storage.unpin-superseded","data":"{\"cid\":\"QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ\"}","ids":"null"},
		{"part":"","topic":"user/A/feed","kind":"wake","event_type":"x","data":"","ids":"{}"}]}`,
		`{"rows":[{"n":0}]}`, // the file in use nowhere: unpinned, and with no gateway here it fails
	}
	Host.TxResults = []string{TxAuto}

	err := DrainOwedUpTo("k", 0, roomyDeadline())

	// MUTATION: the jobs first, the first failure returned — the change's
	// wakes wait on a storage outage.
	if err == nil || len(Host.Publishes) != 1 {
		t.Fatalf("the wake sent, the job's failure said; err=%v publishes=%v", err, Host.Publishes)
	}
}

func TestSweepOwed_aJobThatKeepsFailingIsNeverGivenUp(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1 // every attempt this run reads is its to count
	Host.QueryResults = []string{noJobsDue, `{"rows":[{"change_key":"k1","stuck":1,"attempts":200}]}`, ``}

	SweepOwed(30000, 25)

	// MUTATION: the give-up restored — a file a vanish or a clearing marked
	// stays stored for good once the storage network has failed for two days.
	for _, e := range Host.Executes {
		if strings.Contains(e.Query, "DELETE FROM fanout_owed") && strings.Contains(e.Query, "kind = 'job'") {
			t.Fatalf("a job is never deleted for failing; executed %v", e.Query)
		}
	}
	if loggedSaying("GAVE UP") {
		t.Fatalf("nothing is given up; logs %v", Host.Logs)
	}
	if !loggedSaying("STUCK over an hour") {
		t.Fatalf("a job failing that long stays loud; logs %v", Host.Logs)
	}
}

func TestSweepOwed_aJobPastTwoDaysOfFailuresWaitsSixHours(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1
	Host.QueryResults = []string{noJobsDue, `{"rows":[{"change_key":"k1","stuck":1,"attempts":48}]}`, ``}

	SweepOwed(30000, 25)

	var back *SQLCall
	for i, e := range Host.Executes {
		if strings.Contains(e.Query, "SET attempts = attempts + 1") {
			back = &Host.Executes[i]
		}
	}
	// MUTATION: the long wait dropped — a job that fails for good is tried
	// every hour for ever, each try a storage call in every run's budget.
	if back == nil || !strings.Contains(back.Query, "CASE WHEN attempts >= "+fmt.Sprint(jobLongWaitAfter)+" THEN "+fmt.Sprint(jobLongWaitMs)+"\n") {
		t.Fatalf("after %d attempts the wait is %d ms; got %+v", jobLongWaitAfter, jobLongWaitMs, back)
	}
}

func TestSweepOwed_changesOwingOnlyJobsAreReadApartAndTriedAfterTheWakes(t *testing.T) {
	ResetHost()
	Host.RowsAffected = 1
	Host.QueryResults = []string{
		`{"rows":[{"change_key":"wake1","stuck":0}]}`,
		`{"rows":[{"change_key":"job1","stuck":0}]}`,
		oneOwed, ``,
	}
	Host.TxResults = []string{TxAuto}

	SweepOwed(30000, 25)

	// MUTATION: one list — a backlog of jobs that keep failing takes the
	// places of the wakes and triggers people wait for.
	if len(Host.Queries) < 2 ||
		!strings.Contains(Host.Queries[0].Query, "MIN(kind = 'job') = ?") || Host.Queries[0].Args != `[30000,0,25]` ||
		Host.Queries[1].Args != "[30000,1,"+fmt.Sprint(jobChangesPerRun)+"]" {
		t.Fatalf("the wakes' lane, then the jobs' own; queries %+v", Host.Queries)
	}
	var tried []string
	for _, e := range Host.Executes {
		if strings.Contains(e.Query, "SET attempts = attempts + 1") {
			tried = append(tried, strings.SplitN(strings.Trim(e.Args, `[]"`), `"`, 2)[0])
		}
	}
	if fmt.Sprint(tried) != "[wake1 job1]" {
		t.Fatalf("the change owing a wake first, the jobs after; got %v", tried)
	}
}

func TestSweepOwed_aChangeAnOverlappingSweepCountedFirstIsLeftToIt(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`{"rows":[{"change_key":"k1","stuck":0,"attempts":2}]}`, noJobsDue}
	Host.RowsAffected = 0 // the count moved since this run read it

	drained, failed, err := SweepOwed(30000, 25)

	// MUTATION: the count unconditioned — two sweeps both take the change,
	// and one's give-back cancels the other's back-off.
	if err != nil || drained != 0 || failed != 0 || len(Host.TxOps) != 0 {
		t.Fatalf("left to the run that counted first; drained=%d failed=%d err=%v tx=%d", drained, failed, err, len(Host.TxOps))
	}
	if got := Host.Executes[1].Args; got != `["k1",2]` {
		t.Fatalf("counted from the count read; got %s", got)
	}
}

func TestDrainOwed_aJobThatFailedIsTheAnswerEvenWhenTheWakesStoppedAtTheirBudget(t *testing.T) {
	ResetHost()
	rows := make([]string, 0, owedChunk+2)
	for i := 0; i <= owedChunk; i++ {
		rows = append(rows, `{"part":"","topic":"user/m-`+strings.Repeat("x", i)+`/feed","kind":"wake","event_type":"x","data":"","ids":"{}"}`)
	}
	rows = append(rows, `{"part":"QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ","topic":"job","kind":"job",`+
		`"event_type":"storage.unpin-superseded","data":"{\"cid\":\"QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ\"}","ids":"null"}`)
	Host.QueryResults = []string{`{"rows":[` + strings.Join(rows, ",") + `]}`, `{"rows":[{"n":0}]}`}
	Host.TxResults = []string{TxAuto}

	err := DrainOwedUpTo("k", 1, roomyDeadline())

	// MUTATION: "more owed" answered over the job's failure — the sweep gives
	// the attempt back, and the failing job is retried every run, never
	// backed off, never given up.
	if err == nil || errors.Is(err, errMoreOwed) {
		t.Fatalf("the job's failure; got %v", err)
	}
}

// ONE ATTEMPT COUNT A CHANGE: every
// writer of an owed row takes the change's current count and wait from the
// rows the change already has, in the commit that writes the row — a part
// added to a change that was tried before (the groups of a vanish) starts
// where the change stands. The statements are executed in
// tests/specs/client-write-sql.test.ts and owed-sweep-overlap.test.ts; this
// holds the binding: the key sits in the two places the carry reads it, in
// whatever order the statement's own arguments run.

// placeholdersBefore is how many `?` stand in `sql` before `marker`: the index
// of the argument that marker's first `?` binds.
func placeholdersBefore(t *testing.T, sql, marker string) int {
	t.Helper()
	at := strings.Index(sql, marker)
	if at < 0 {
		t.Fatalf("no %q in:\n%s", marker, sql)
	}
	return strings.Count(sql[:at], "?")
}

func TestOwedWriters_everyRowAddedToAChangeTakesTheChangesCountAndWait(t *testing.T) {
	w := vectorWrite(t, "test.carry", "U", "n-carry")
	key := w.key // the write's key is derived from op, caller and the request's nonce
	home := "conversation/c1"
	copyOf := Copy{Kind: CopyEvent, EventType: "conversation.updated", IDs: map[string]string{"c": "c1"}}
	selected := Cond{`SELECT 'user/' || user_id || '/feed' AS topic FROM conversation_participants WHERE conversation_id = ?`,
		[]interface{}{"c1"}}
	marks, events := w.Across(Across{
		Name: "set", Refs: Cond{`SELECT conversation_id AS ref FROM conversations WHERE conversation_id = ?`, []interface{}{"c1"}},
		Event: AcrossEvent{Type: "conversation.created", JSON: `json_object('c', m.ref)`, IDs: `json_object('c', m.ref)`},
	})
	_ = marks

	// The fifth writer, a device's prekey wake, owes under its own key.
	wakeKey := PrekeyLowChangeKey("U", "d1")
	wakeOp := func() DBOp { return PrekeyLowWakeOps("U", "d1", "msg")[0] }
	keyOf := map[string]string{"PrekeyLowOweSQL": wakeKey}

	writers := map[string]DBOp{
		"OweTo (named topics)":       w.OweTo(home, copyOf, []string{"user/A/feed"})[0],
		"OweToSelected":              w.OweToSelected(home, copyOf, selected)[0],
		"OweRows":                    w.OweRows(home, copyOf, RowData{Topic: `'user/' || p.user_id || '/feed'`, JSON: `'{}'`, From: `FROM conversation_participants p WHERE p.conversation_id = ?`, Args: []interface{}{"c1"}})[0],
		"HomeWakeOp":                 HomeWakeOp(key, home, "conversation.updated", map[string]string{"c": "c1"}, w.Applied()),
		"Across (the event's wakes)": events[len(events)-1],
		"PrekeyLowOweSQL":            wakeOp(),
		"OwePushTrigger":             w.OwePushTrigger(home, "messages:new", "message.new", map[string]string{"c": "c1"})[0],
	}
	for name, op := range writers {
		if !strings.Contains(op.SQL, "INSERT INTO fanout_owed") || !strings.Contains(op.SQL, "attempts, next_attempt_at)") {
			t.Fatalf("%s: does not name the carried columns:\n%s", name, op.SQL)
		}
		if got := strings.Count(op.SQL, "?"); got != len(op.Args) {
			t.Fatalf("%s: %d placeholders for %d arguments", name, got, len(op.Args))
		}
		for _, marker := range []string{
			"(SELECT COALESCE(MAX(attempts), 0) FROM fanout_owed WHERE change_key = ?)",
			"(SELECT COALESCE(MAX(next_attempt_at), 0) FROM fanout_owed WHERE change_key = ?)",
		} {
			// The `?` of the carry's own change_key is the marker's last.
			at := placeholdersBefore(t, op.SQL, marker) + strings.Count(marker, "?") - 1
			want := key
			if k, ok := keyOf[name]; ok {
				want = k
			}
			if at >= len(op.Args) || op.Args[at] != want {
				t.Fatalf("%s: %q reads change_key %v, want %q (args %v)", name, marker, op.Args[at], want, op.Args)
			}
		}
	}
}

// noJobsDue is the second lane's read (dueChanges, jobs only) with nothing due.
const noJobsDue = `{"rows":[]}`
