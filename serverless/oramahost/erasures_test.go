//go:build !wasip1

// A file released is erased from the storage network by the queue: a lane
// leases a batch, deletes it in one host call, and records every outcome in one
// commit right after it — never a file something else still holds, never a
// privacy delete ended on an answer that does not say its blocks are going, and
// never one given up.
//
// RULE FOR THIS FILE: every case traces to that contract.
package oramahost

import (
	"encoding/json"
	"strconv"
	"strings"
	"testing"
)

// batchOf scripts the read of a lane's batch after its held files are dropped.
func batchOf(privacy int, ids ...string) string {
	rows := make([]string, len(ids))
	for i, id := range ids {
		rows[i] = `{"file_id":"` + id + `","privacy":` + strconv.Itoa(privacy) + `,"attempts":1}`
	}
	return `{"rows":[` + strings.Join(rows, ",") + `]}`
}

// laneOf scripts one lane run that takes one batch of `ids` and finds nothing
// more: the load at its start, the lease, the batch, the next lease taking
// nothing, the stale count.
func laneOf(privacy int, ids ...string) {
	ResetHost()
	Host.QueryResults = []string{
		`{"rows":[{"live":0,"due":1}]}`, // start: no second lane
		batchOf(privacy, ids...),
		`{"rows":[{"n":0}]}`, // stale
	}
	Host.ExecuteResults = []string{
		`{"rows_affected":` + strconv.Itoa(len(ids)) + `}`, // the lease
		`{"rows_affected":0}`,                              // nothing more
	}
	Host.TxAutoWhenEmpty = true
}

// recordOf is the record commit's ops (the last transaction), as sent.
func recordOf(t *testing.T) string {
	t.Helper()
	if len(Host.TxOps) == 0 {
		t.Fatal("no commit")
	}
	return Host.TxOps[len(Host.TxOps)-1]
}

func TestRunEraseLane_aBatchIsOneHostCallAndOneRecord(t *testing.T) {
	laneOf(1, fileA, fileB)
	tally, err := RunEraseLane(NowMillis() + EraseRunCapMs)
	if err != nil {
		t.Fatal(err)
	}
	// MUTATION: the batch looped over the single call — a call per file.
	if len(FileDeleteManyCalls) != 1 || len(FileDeleteManyCalls[0]) != 2 || len(FileDeleteCalls) != 0 {
		t.Fatalf("one call for the batch; many %v single %v", FileDeleteManyCalls, FileDeleteCalls)
	}
	// MUTATION: a privacy delete sent without eviction.
	if !FileDeleteManyImmediate[0] {
		t.Fatal("a privacy batch evicts")
	}
	if tally.Erased != 2 {
		t.Fatalf("both erased; %+v", tally)
	}
	// Held drop, then the record: two commits.
	// MUTATION: the record split from the claims — rows ended, claims left.
	rec := recordOf(t)
	for _, want := range []string{"DELETE FROM file_claims WHERE released_min IS NOT NULL",
		"DELETE FROM file_erasures WHERE lease_token = ?", fileA, fileB} {
		if !strings.Contains(rec, want) {
			t.Fatalf("record lacks %q: %s", want, rec)
		}
	}
	if len(Host.TxOps) != 2 {
		t.Fatalf("held drop then record; %d commits", len(Host.TxOps))
	}
}

func TestRunEraseLane_aRoutineBatchLeavesTheBlocksToTheCollection(t *testing.T) {
	laneOf(0, fileA)
	RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: an expiry evicting — a routine delete made a privacy one.
	if len(FileDeleteManyImmediate) != 1 || FileDeleteManyImmediate[0] {
		t.Fatalf("not immediate; %v", FileDeleteManyImmediate)
	}
}

func TestRunEraseLane_eachFileIsJudgedAlone(t *testing.T) {
	laneOf(1, fileA, fileB)
	FileDeleteRefusedAs(fileA, "SERVICE_UNAVAILABLE")
	tally, _ := RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: one failure failing the batch; a failed file ended.
	if tally.Failed != 1 || tally.Erased != 1 {
		t.Fatalf("A failed, B erased; %+v", tally)
	}
	rec := recordOf(t)
	if !strings.Contains(rec, `[\"`+fileB+`\"]`) || strings.Contains(rec, fileA) {
		t.Fatalf("only B ended; A given back by the catch-all: %s", rec)
	}
	// MUTATION: a failed row left under the lease, or due at once.
	if !strings.Contains(rec, "SET lease_token = NULL, lease_until = 0 WHERE lease_token = ?") {
		t.Fatalf("the rest given back, its back-off kept: %s", rec)
	}
}

// recordLists reads, from the record commit, the ids it ends and the ids it asks again.
func recordLists(t *testing.T) (erased, again string) {
	t.Helper()
	var tx struct {
		Ops []struct {
			Args []interface{} `json:"args"`
		} `json:"ops"`
	}
	if err := json.Unmarshal([]byte(recordOf(t)), &tx); err != nil || len(tx.Ops) != 5 {
		t.Fatalf("the record's five ops: %v %s", err, recordOf(t))
	}
	return tx.Ops[2].Args[1].(string), tx.Ops[3].Args[1].(string)
}

func TestRunEraseLane_aPrivacyFileStillBeingDeletedIsAskedAgainSoon(t *testing.T) {
	laneOf(1, fileA)
	FileDeleteAnswers(fileA, `{"ok":true,"status":"deleting","evicted":"pending"}`)
	tally, _ := RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: a file being deleted ended with the erased.
	if er, ag := recordLists(t); er != `[]` || ag != `["`+fileA+`"]` {
		t.Fatalf("asked again, not ended; erased %s again %s", er, ag)
	}
	rec := recordOf(t)
	// MUTATION: ended on "being deleted"; left under the lease or backed off.
	if tally.Again != 1 || tally.Erased != 0 ||
		!strings.Contains(rec, "next_attempt_at = (unixepoch('now') * 1000) + 5000") ||
		!strings.Contains(rec, `[\"`+fileA+`\"]`) {
		t.Fatalf("asked again in 5 s; %+v %s", tally, rec)
	}
}

func TestRunEraseLane_aPrivacyAnswerWithoutAWordOnEvictionFails(t *testing.T) {
	laneOf(1, fileA)
	FileDeleteAnswers(fileA, `{"ok":true,"status":"ok"}`)
	tally, _ := RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: read as done — an answer that does not say what was asked.
	if er, _ := recordLists(t); tally.Failed != 1 || er != `[]` {
		t.Fatalf("failed, kept; %+v erased %s", tally, er)
	}
}

func TestRunEraseLane_blocksNotRemovedAreSaidAndCounted(t *testing.T) {
	laneOf(1, fileA, fileB)
	FileDeleteAnswers(fileA, `{"ok":true,"status":"ok","evicted":"skipped"}`)
	FileDeleteAnswers(fileB, `{"ok":true,"status":"ok","evicted":"shared"}`)
	tally, _ := RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: a skipped eviction read as a clean erase, said nowhere.
	if tally.Unevicted != 1 || tally.Shared != 1 || tally.Erased != 0 {
		t.Fatalf("counted apart; %+v", tally)
	}
	// MUTATION: said at info, where no alert reads it.
	if !saidAtError("unevicted=1 shared=1") {
		t.Fatalf("said at error; logs %v", Host.Logs)
	}
	// Its rows are gone at the network: nothing can ask again, so they end.
	if rec := recordOf(t); !strings.Contains(rec, fileA) || !strings.Contains(rec, fileB) {
		t.Fatalf("both ended; %s", rec)
	}
}

func TestRunEraseLane_aHeldFileIsDroppedBeforeTheCall(t *testing.T) {
	// The held drop runs in its own commit before the batch is read: what is
	// read back is what is sent.
	laneOf(1, fileB)
	RunEraseLane(NowMillis() + EraseRunCapMs)
	drop := Host.TxOps[0]
	// MUTATION: a held file sent to the host; the drop not read in the statement.
	if !strings.Contains(drop, "o.unpinned_at IS NULL") || !strings.Contains(drop, "fc.released_min IS NULL") {
		t.Fatalf("held read inside the drop: %s", drop)
	}
	if len(FileDeleteManyCalls) != 1 || len(FileDeleteManyCalls[0]) != 1 || FileDeleteManyCalls[0][0] != fileB {
		t.Fatalf("only what is still queued is sent; %v", FileDeleteManyCalls)
	}
}

func TestRunEraseLane_aWholeCallFailureGivesTheBatchBackBackedOff(t *testing.T) {
	for name, raw := range map[string]string{
		"no answer":   "",
		"not json":    "nope",
		"refused":     `{"error":"down","code":"SERVICE_UNAVAILABLE"}`,
		"short":       `{"ok":true,"results":[]}`,
		"other files": `{"ok":true,"results":[{"file_id":"` + fileB + `","ok":true,"status":"ok","evicted":"pending"}]}`,
	} {
		laneOf(1, fileA)
		FileDeleteManyAnswers = []string{raw}
		tally, _ := RunEraseLane(NowMillis() + EraseRunCapMs)
		// MUTATION: an answer that does not name the batch read as erased.
		if tally.Erased != 0 || tally.Failed != 1 || !Executed("UPDATE file_erasures SET lease_token = NULL, lease_until = 0 WHERE lease_token = ?") {
			t.Fatalf("%s: failed, given back; %+v %v", name, tally, Host.Executes)
		}
	}
}

func TestRunEraseLane_storageCallsSpentGiveTheBatchBackUncountedAndHandOn(t *testing.T) {
	laneOf(1, fileA)
	Host.QueryResults = append(Host.QueryResults[:2], `{"rows":[{"live":0,"due":1}]}`)
	FileDeleteManyAnswers = []string{`{"error":"too many","code":"RATE_LIMITED"}`}
	tally, _ := RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: an untried file backed off; the rest left to the cron.
	if tally.Failed != 0 || !Executed("attempts = attempts - 1") {
		t.Fatalf("given back untried; %+v %v", tally, Host.Executes)
	}
	if len(Host.AsyncInvokes) != 1 {
		t.Fatalf("handed on; %v", Host.AsyncInvokes)
	}
}

func TestRunEraseLane_theLeaseEndsWithTheLane(t *testing.T) {
	ResetHost()
	Host.ClockMs = 1_000_000
	Host.QueryResults = []string{`{"rows":[{"live":0,"due":0}]}`, `{"rows":[{"n":0}]}`}
	Host.ExecuteResults = []string{`{"rows_affected":0}`}
	RunEraseLane(NowMillis() + 10_000)
	// MUTATION: a fixed lease — a lane cut at 30 s blocks a slot for a minute.
	var args []interface{}
	if len(Host.Executes) > 0 {
		_ = json.Unmarshal([]byte(Host.Executes[0].Args), &args)
	}
	if len(args) != 2 || args[1] != float64(12000) {
		t.Fatalf("the lease is the lane's end plus the margin; %v", Host.Executes)
	}
}

func TestRunEraseLane_noBatchStartedWithLessThanTheFloorLeft(t *testing.T) {
	// The first call takes 46 s of the run: 14 s are left, under the floor, so
	// no second batch starts and the rest is handed on.
	ResetHost()
	Host.ClockMs = 1_000_000
	FileDeleteTakesMs = EraseRunCapMs - eraseBatchFloorMs + 1_000
	Host.QueryResults = []string{
		`{"rows":[{"live":0,"due":1}]}`,
		batchOf(1, fileA),
		`{"rows":[{"live":1,"due":5}]}`,
	}
	Host.ExecuteResults = []string{`{"rows_affected":1}`}
	Host.TxAutoWhenEmpty = true
	RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: a batch started with too little left for the host to answer
	// and the lane to record it.
	leases := 0
	for _, e := range Host.Executes {
		if strings.Contains(e.Query, "SET lease_token = ?, lease_until") {
			leases++
		}
	}
	if len(FileDeleteManyCalls) != 1 || leases != 1 {
		t.Fatalf("one lease, one call; leases %d calls %v", leases, FileDeleteManyCalls)
	}
	// MUTATION: the rest left to the next minute's cron.
	if len(Host.AsyncInvokes) != 1 || Host.AsyncInvokes[0].Name != EraseFunction {
		t.Fatalf("handed on; %v", Host.AsyncInvokes)
	}
}

func TestRunEraseLane_anotherBatchWhileTheFloorIsLeftWhateverTheLastTook(t *testing.T) {
	// Each call takes 30 s of the 60 s run: after the first, 30 s are left, so
	// the second starts though the first took as long; after it nothing is left.
	ResetHost()
	Host.ClockMs = 1_000_000
	FileDeleteTakesMs = 30_000
	Host.QueryResults = []string{
		`{"rows":[{"live":0,"due":1}]}`,
		batchOf(1, fileA),
		batchOf(1, fileB),
		`{"rows":[{"live":1,"due":0}]}`,
	}
	Host.ExecuteResults = []string{`{"rows_affected":1}`, `{"rows_affected":1}`}
	Host.TxAutoWhenEmpty = true
	RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: the next batch judged by the last call's length — a lane that
	// leaves half its run unused.
	if len(FileDeleteManyCalls) != 2 {
		t.Fatalf("two batches; %v", FileDeleteManyCalls)
	}
}

func TestRunEraseLane_theFirstBatchIsTakenWhateverTheTime(t *testing.T) {
	laneOf(1, fileA)
	RunEraseLane(NowMillis() - 1)
	// MUTATION: a lane that starts late does nothing but hand on — a chain of
	// invocations that never erases.
	if len(FileDeleteManyCalls) != 1 {
		t.Fatalf("the first batch; %v", FileDeleteManyCalls)
	}
}

func TestRunEraseLane_noContinuationWhileEveryLaneIsBusy(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`{"rows":[{"live":0,"due":1}]}`,
		batchOf(1, fileA),
		`{"rows":[{"live":2,"due":9}]}`,
	}
	Host.ExecuteResults = []string{`{"rows_affected":1}`}
	Host.TxAutoWhenEmpty = true
	RunEraseLane(NowMillis() - 1)
	// MUTATION: a continuation whatever the lanes at work.
	if len(Host.AsyncInvokes) != 0 {
		t.Fatalf("no lane past the cap; %v", Host.AsyncInvokes)
	}
}

func TestStartLane_onlyForMoreThanABatchAndAFreeLane(t *testing.T) {
	for _, c := range []struct {
		load string
		want int
	}{
		{`{"rows":[{"live":1,"due":` + strconv.Itoa(EraseBatch+1) + `}]}`, 1},
		// MUTATION: a second lane for files the first takes anyway.
		{`{"rows":[{"live":1,"due":` + strconv.Itoa(EraseBatch) + `}]}`, 0},
		// MUTATION: a lane past the cap.
		{`{"rows":[{"live":2,"due":500}]}`, 0},
	} {
		ResetHost()
		Host.QueryResults = []string{c.load}
		startLane()
		if len(Host.AsyncInvokes) != c.want {
			t.Fatalf("%s: %d lanes started", c.load, len(Host.AsyncInvokes))
		}
	}
}

func TestRunEraseLane_aValueThatIsNoStoredFileIsDroppedWithNoCall(t *testing.T) {
	laneOf(1, "https://example.com/x")
	tally, _ := RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: a value that is not a file id handed to the host.
	if len(FileDeleteManyCalls) != 0 || tally.Invalid != 1 || !strings.Contains(recordOf(t), "example.com") {
		t.Fatalf("dropped, no call; %v %+v", FileDeleteManyCalls, tally)
	}
}

func TestLeaseBatchSQL_aBatchOfOneKindByLanesNotRows(t *testing.T) {
	for _, want := range []string{
		// MUTATION: a file a live lease holds taken again.
		"lease_until <= (unixepoch('now') * 1000)",
		// MUTATION: classes mixed in one call, privacy not first.
		"privacy = (SELECT MAX(privacy) FROM file_erasures",
		// MUTATION: the attempt counted after the call.
		"attempts = attempts + 1",
		"next_attempt_at = (unixepoch('now') * 1000) + MIN(15000 * (1 << MIN(attempts, 8)), 3600000)",
		// MUTATION: lanes counted as rows — one batch fills the cap.
		"COUNT(DISTINCT lease_token)",
		"LIMIT 16)",
	} {
		if !strings.Contains(leaseBatchSQL, want) {
			t.Fatalf("leaseBatchSQL lacks %q:\n%s", want, leaseBatchSQL)
		}
	}
}

func TestEraseKick_eachKickIsItsOwnPublishAndNamesNothing(t *testing.T) {
	a, b := NewEraseKickCopy(), NewEraseKickCopy()
	// MUTATION: a constant payload — the platform drops a second kick within 30 s;
	// a nonce drawn from the write — a vanish's kick computable from its user.
	if a.Data["k"] == b.Data["k"] || a.Data["k"] == "" || len(a.Data) != 1 || a.Kind != CopyPublish {
		t.Fatalf("a random nonce of its own, nothing else; %v %v", a, b)
	}
	ResetHost()
	KickErase()
	KickErase()
	if len(Host.Publishes) != 2 || Host.Publishes[0].Data == Host.Publishes[1].Data {
		t.Fatalf("two kicks, two payloads; %v", Host.Publishes)
	}
}

func TestRunEraseLane_aBatchWithAnyPrivacyRowEvicts(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`{"rows":[{"live":0,"due":1}]}`,
		// Leased routine; the first row raised to a privacy delete since.
		`{"rows":[{"file_id":"` + fileA + `","privacy":1,"attempts":1},{"file_id":"` + fileB + `","privacy":0,"attempts":1}]}`,
		`{"rows":[{"n":0}]}`,
	}
	Host.ExecuteResults = []string{`{"rows_affected":2}`, `{"rows_affected":0}`}
	Host.TxAutoWhenEmpty = true
	RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: the last row's kind for the batch — a privacy delete sent routine.
	if len(FileDeleteManyImmediate) != 1 || !FileDeleteManyImmediate[0] {
		t.Fatalf("immediate; %v", FileDeleteManyImmediate)
	}
}

func TestRunEraseLane_aRowRaisedToPrivacyDuringARoutineCallIsCountedNotEvicted(t *testing.T) {
	laneOf(0, fileA, fileB)
	Host.TxAutoWhenEmpty = false
	Host.TxResults = []string{
		TxAuto, // held drop
		`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1},{"rows_affected":1},{"rows_affected":0},{"rows_affected":0}]}`,
	}
	tally, _ := RunEraseLane(NowMillis() + EraseRunCapMs)
	// MUTATION: the raised row ended as a clean erase, said nowhere.
	if tally.Unevicted != 1 || tally.Erased != 1 {
		t.Fatalf("one unevicted, one erased; %+v", tally)
	}
	var tx struct {
		Ops []struct {
			Args []interface{} `json:"args"`
		} `json:"ops"`
	}
	_ = json.Unmarshal([]byte(recordOf(t)), &tx)
	// MUTATION: the routine flag not passed — the raised rows are not told apart.
	if len(tx.Ops) != 5 || tx.Ops[1].Args[1] != float64(1) {
		t.Fatalf("a routine record; %s", recordOf(t))
	}
}

func TestRunEraseLane_takesBatchAfterBatchWhileTheyFit(t *testing.T) {
	ResetHost()
	Host.ClockMs = 1_000_000
	FileDeleteTakesMs = 1_000
	Host.QueryResults = []string{
		`{"rows":[{"live":0,"due":1}]}`,
		batchOf(1, fileA),
		batchOf(1, fileB),
		`{"rows":[{"n":0}]}`,
	}
	Host.ExecuteResults = []string{`{"rows_affected":1}`, `{"rows_affected":1}`, `{"rows_affected":0}`}
	Host.TxAutoWhenEmpty = true
	end := NowMillis() + EraseRunCapMs
	RunEraseLane(end)
	// MUTATION: one batch per run — the rest waits for another invocation.
	if len(FileDeleteManyCalls) != 2 {
		t.Fatalf("two batches; %v", FileDeleteManyCalls)
	}
	// MUTATION: the second lease as long as the first — it outlives its lane.
	var leases []float64
	for _, e := range Host.Executes {
		if strings.Contains(e.Query, "SET lease_token = ?, lease_until") {
			var args []interface{}
			_ = json.Unmarshal([]byte(e.Args), &args)
			leases = append(leases, args[1].(float64))
		}
	}
	if len(leases) != 3 || !(leases[1] < leases[0]) || leases[0] != float64(EraseRunCapMs+eraseLeaseMarginMs) {
		t.Fatalf("each lease the lane's remaining time plus the margin; %v", leases)
	}
}

func TestEraseConstants(t *testing.T) {
	// MUTATION: a batch the host refuses; a lease shorter than the run a call
	// can block in; a floor under the host's answer margin of 3 s (a fifth of
	// the time left), or one that leaves room for no batch after the first.
	if EraseBatch > MaxFilesPerDelete || EraseRunCapMs != 60*1000 ||
		eraseBatchFloorMs < 5*3*1000 || eraseBatchFloorMs >= EraseRunCapMs {
		t.Fatalf("batch %d run %d floor %d", EraseBatch, EraseRunCapMs, eraseBatchFloorMs)
	}
}

func TestQueueErasuresOp_keepsAQueuedFilesFirstKind(t *testing.T) {
	op := QueueErasuresOp(false, `SELECT file_id FROM file_claims WHERE user_id = ?`, "u1")
	// MUTATION: a plain insert — a release of a file queued already fails its
	// whole commit; the kind kept as first queued — an expiry queued first and a
	// delete for everyone after it, and the file is never evicted.
	if !strings.Contains(op.SQL, "ON CONFLICT(file_id) DO UPDATE SET privacy = MAX(privacy, excluded.privacy)") {
		t.Fatalf("a queued file keeps its row, made private by a privacy release; got %s", op.SQL)
	}
	if len(op.Args) != 3 || op.Args[0] != 0 || op.Args[1] != 0 || op.Args[2] != "u1" {
		t.Fatalf("the kind, not cleared, then the query's args; got %v", op.Args)
	}
	// MUTATION: a delete for everyone's files marked as a "Free up space"'s —
	// the Storage card says files are being removed after a delete.
	if c := QueueClearedOp(`SELECT ? AS file_id`, "f"); c.Args[0] != 1 || c.Args[1] != 1 ||
		!strings.Contains(c.SQL, "cleared = MAX(cleared, excluded.cleared)") {
		t.Fatalf("a clearing's files are private and marked; got %v %s", c.Args, c.SQL)
	}
}
