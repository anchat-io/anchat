//go:build !wasip1

// Work a committed change owes outside the database runs until it succeeds,
// and never undoes what is still in use.
//
// RULE FOR THIS FILE: every case traces to that contract.
package oramahost

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func TestJobs_anAvatarChangeOwesItsOwnersRelease(t *testing.T) {
	w := ClientWrite{op: "t", key: "k"}
	// MUTATION: an unchanged avatar owing a release.
	if ops := w.OweUnpinSuperseded("ipfs://QmeCs7hg614XQtizNogYNdpMGSwfjYmjdUiKrz8RRpp5XW", "ipfs://QmeCs7hg614XQtizNogYNdpMGSwfjYmjdUiKrz8RRpp5XW", "user:u1"); len(ops) != 0 {
		t.Fatalf("an unchanged avatar owes nothing; got %v", ops)
	}
	// Any change owes the owner's release, from no avatar or an NFT's URL too:
	// two changes made at once may each read an old value that is not what
	// the other replaced. The job names the owner only.
	for _, c := range [][2]string{
		{"", "ipfs://QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"},
		{"https://nft.example/a.png", "ipfs://QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"},
		{"ipfs://QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ", ""},
	} {
		ops := w.OweUnpinSuperseded(c[0], c[1], "user:u1")
		if len(ops) != 1 || !strings.Contains(ops[0].SQL, "INSERT INTO fanout_owed") {
			t.Fatalf("%v owes its owner's release; got %v", c, ops)
		}
		if got := fmt.Sprint(ops[0].Args); !strings.Contains(got, `{"owner":"user:u1"}`) || strings.Contains(got, "Qm") {
			t.Fatalf("the job names the owner, never a file; got %s", got)
		}
	}
}

func TestJobs_aFileAnotherHoldsIsNotUnpinnedAndTheJobIsDone(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`{"rows":[{"part":"user:u1","topic":"job","kind":"job","event_type":"storage.unpin-superseded","data":"{\"owner\":\"user:u1\"}","ids":"null"}]}`,
		`{"rows":[{"cid":"QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"}]}`, // claimed, not shown
		`{"rows":[{"owned":1,"shows":0,"used":1}]}`,                           // another group shows it
	}
	Host.ExecuteResults = []string{`{"rows_affected":1}`}

	if err := DrainOwedUpTo("k", 0, roomyDeadline()); err != nil {
		t.Fatal(err)
	}

	// MUTATION: the reference check dropped — the file another holds is
	// unpinned (with no gateway here it fails, and the job stays owed).
	if !Executed("DELETE FROM fanout_owed") || !Executed("DELETE FROM avatar_files") {
		t.Fatalf("the file kept, this owner's claim dropped, the job done; executes %v", Host.Executes)
	}
}

func TestJobs_aJobThatFailedStaysOwed(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`{"rows":[{"part":"user:u1","topic":"job","kind":"job","event_type":"storage.unpin-superseded","data":"{\"owner\":\"user:u1\"}","ids":"null"}]}`,
		``, // the read of the owner's replaced files fails
	}

	err := DrainOwedUpTo("k", 0, roomyDeadline())

	// MUTATION: a failed job's row deleted — the unpin forgotten.
	if err == nil || Executed("DELETE FROM fanout_owed") {
		t.Fatalf("a failed job is an error and stays owed; err %v executes %v", err, Host.Executes)
	}
}

func TestFileInUseElsewhere_anUnreadableAnswerIsCouldNotTell(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{`{"rows":[{"n":1}]}`}
	if inUse, ok := FileInUseElsewhere(fileA, "a1"); !ok || !inUse {
		t.Fatalf("in use; inUse=%v ok=%v", inUse, ok)
	}
	// The attachments' two columns, the row it excepts, and the file claims
	// with its own claim excepted. No avatar claim: an avatar
	// is a content id, never a stored file id (migration 0309).
	if got := Host.Queries[0].Args; got != `["`+fileA+`","`+fileA+`","a1","`+fileA+`","a1"]` {
		t.Fatalf("the file everywhere, the row it excepts once; got %s", got)
	}
	if q := Host.Queries[0].Query; strings.Contains(q, "avatar_files") || !strings.Contains(q, "o.thumbnail_file_id") {
		t.Fatalf("the attachments' and the claims' file ids, no avatar; got %s", q)
	}
	ResetHost()
	Host.QueryResults = []string{``}
	// MUTATION: a failed read taken for "free" — a file in use deleted.
	if _, ok := FileInUseElsewhere(fileA, "a1"); ok {
		t.Fatal("could not tell")
	}
}

func TestClearMarkedAttachments_theFirstUnpinThatFailsStopsTheRestAndRecordsNothing(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`{"rows":[{"attachment_id":"a1","file_id":"` + fileA + `","shared":0},
		          {"attachment_id":"a2","file_id":"` + fileB + `","shared":0}]}`,
		`{"rows":[]}`, // nothing freeable yet
	}
	// No storage secrets here: the first unpin fails.

	err := clearMarkedAttachments("k", roomyDeadline())

	// MUTATION: the loop carrying on past a failure — every row tried against
	// a storage network that hangs, the run's time spent on one change; or the
	// failed row recorded unpinned, and deleted with its file still pinned.
	if err == nil || Executed("SET unpinned_at") {
		t.Fatalf("failed, nothing recorded unpinned; err=%v executes=%v", err, Host.Executes)
	}
	if n := strings.Count(strings.Join(Host.Logs, "\n"), "delete_failed"); n != 1 {
		t.Fatalf("one unpin tried; got %d", n)
	}
	// MUTATION: the failure not counted — the same file first in line on
	// every run, holding back every row behind it.
	if !Executed("SET unpin_failures = unpin_failures + 1") {
		t.Fatalf("the failure counted on its row; executes %v", Host.Executes)
	}
	// MUTATION: no page — a clear of thousands reads every marked row, with
	// the shared-file check of each, in one query.
	if q := Host.Queries[0]; !strings.Contains(q.Query, "ORDER BY ma.unpin_failures, ma.attachment_id") ||
		!strings.Contains(q.Args, fmt.Sprint(clearPageRows)) {
		t.Fatalf("a page at a time, the files that failed last; got %s %s", q.Query, q.Args)
	}
}

func TestClearMarkedAttachments_aClearOfMoreThanAPageReadsTheNextWhileItHasTime(t *testing.T) {
	ResetHost()
	rows := make([]string, 0, clearPageRows)
	for i := 0; i < clearPageRows; i++ {
		rows = append(rows, `{"attachment_id":"a`+fmt.Sprint(i)+`","file_id":"not-a-file-id","shared":0}`)
	}
	// A full page, every row recorded without a storage call; then nothing left.
	Host.QueryResults = []string{`{"rows":[` + strings.Join(rows, ",") + `]}`, `{"rows":[]}`, `{"rows":[]}`}

	err := clearMarkedAttachments("k", roomyDeadline())

	// MUTATION: one page a run — a clear of thousands needs a sweep run (a
	// minute) per twenty rows though the run has time for them all.
	if err != nil {
		t.Fatalf("every marked row done, nothing owed; got %v", err)
	}
	if n := strings.Count(strings.Join(Host.Logs, "\n"), "not a stored file id"); n != clearPageRows {
		t.Fatalf("the page handled; got %d", n)
	}
	pages := 0
	for _, q := range Host.Queries {
		if strings.Contains(q.Query, "AS thumb_shared") {
			pages++
		}
	}
	if pages != 2 {
		t.Fatalf("a full page is followed by a read of the next; got %d page reads", pages)
	}
}

// ---- The job runs only where there is time for it ------------------------

const (
	cidA = "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"
	cidB = "QmZr4QqKSbyx7CESSPNhroj32CwYAX7kZ3P43ffxBQbntU"
	cidC = "QmeCs7hg614XQtizNogYNdpMGSwfjYmjdUiKrz8RRpp5XW"
	cidT = "Qmds1Nk4hXtR9JvVf2pQ7ZmWc3sGyUe8LbKaD5FnPqRtYw"

	// Stored file ids (migration 0309): an attachment's file, as the clearing names it.
	fileA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	fileB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	fileC = "cccccccccccccccccccccccccccccccc"
	fileT = "0123456789abcdef0123456789abcdef"
)

// roomyDeadline: a run with all the time it needs.
func roomyDeadline() int64 { return NowMillis() + 10*60*1000 }

const storageT0 = int64(1800000000000)

// slowStorage: a host whose storage network answers each call with the
// statuses given, taking 26 s of the clock for each — devnet's worst — and
// whose token is already exchanged (the exchange is a call of its own).
func slowStorage(t *testing.T, statuses ...int) {
	t.Helper()
	ResetHost()
	cachedStorageJwt = "jwt"
	t.Cleanup(func() { cachedStorageJwt = "" })
	Host.Secrets["STORAGE_GATEWAY_URL"] = "https://ns.example"
	Host.Secrets["STORAGE_NS_API_KEY"] = "k"
	Host.ClockMs = storageT0
	Host.HTTPTakesMs = 26 * 1000
	for _, st := range statuses {
		Host.HTTPResults = append(Host.HTTPResults, fmt.Sprintf(`{"status":%d,"body":"{}"}`, st))
	}
}

func markedRows(rows ...string) string { return `{"rows":[` + strings.Join(rows, ",") + `]}` }

func markedRow1(id, cid string) string {
	return `{"attachment_id":"` + id + `","file_id":"` + cid + `","shared":0}`
}

// argsExecuted: the arguments of every statement run (not committed) that holds
// `fragment`, in order — `["a1"] ["a2"]`.
func argsExecuted(fragment string) string {
	var out []string
	for _, e := range Host.Executes {
		if strings.Contains(e.Query, fragment) {
			out = append(out, e.Args)
		}
	}
	return strings.Join(out, " ")
}

func TestDrainOwed_aRequestRunsNoJobAndSaysTheyAreTheSweeps(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`{"rows":[{"part":"","topic":"job","kind":"job","event_type":"storage.clear-attachments","data":"null","ids":"null"}]}`,
	}

	err := DrainOwed("k")

	// MUTATION: the job run before the answer — a request waits on 15-26 s
	// storage calls, is killed by its client's 30 s, and every retry begins
	// again.
	if err != nil || len(Host.Queries) != 1 || len(Host.HTTPCalls) != 0 || Executed("DELETE FROM fanout_owed") {
		t.Fatalf("no job run, none deleted, no error; err=%v queries=%d http=%d executes=%v",
			err, len(Host.Queries), len(Host.HTTPCalls), Host.Executes)
	}
	if !loggedSaying("are the sweep's") {
		t.Fatalf("where a job is left it is said; logs %v", Host.Logs)
	}
}

func TestClearMarkedAttachments_stopsBeforeACallThatWouldEndPastItsDeadline(t *testing.T) {
	slowStorage(t, 200, 200, 200)
	Host.QueryResults = []string{
		markedRows(markedRow1("a1", fileA), markedRow1("a2", fileB), markedRow1("a3", fileC)),
		`{"rows":[]}`,
	}
	// The sweep's 60 s, less its 5 s reserve.
	deadline := storageT0 + SweepTimeoutSeconds*1000 - sweepReserveMs

	err := clearMarkedAttachments("k", deadline)

	// MUTATION: the limit a count, not time — a third call starts at 52 s and
	// the sweep's 60 s kills the run before its release commit.
	if !errors.Is(err, errMoreOwed) {
		t.Fatalf("a stop at the deadline is more owed, never a failure; got %v", err)
	}
	if len(Host.HTTPCalls) != 2 {
		t.Fatalf("two calls fit (0-26 s, 26-52 s), the third (52 s + 28 s > 55 s) does not; got %v", Host.HTTPCalls)
	}
	// Each file recorded the moment its unpin was confirmed; the third untouched.
	if got := argsExecuted("SET unpinned_at"); got != `["a1"] ["a2"]` {
		t.Fatalf("a1 and a2 recorded, a3 not; got %s", got)
	}
	// MUTATION: a budget stop counted as a failed unpin — the file backs off
	// behind others for nothing.
	if Executed("unpin_failures") {
		t.Fatalf("a stop at the deadline fails nothing; executes %v", Host.Executes)
	}
	// The release still ran: the read of what is released.
	released := false
	for _, q := range Host.Queries {
		released = released || strings.Contains(q.Query, "ma.unpinned_at IS NOT NULL OR ma.file_id IS NULL")
	}
	if !released {
		t.Fatalf("the release of the rows done runs after a stop; queries %v", Host.Queries)
	}
}

func TestClearMarkedAttachments_theReleaseCommitRunsForTheRowsDoneAfterABudgetStop(t *testing.T) {
	slowStorage(t, 200)
	Host.QueryResults = []string{
		markedRows(markedRow1("a1", fileA), markedRow1("a2", fileB)),
		// What the release reads: a1, recorded released by this run.
		`{"rows":[{"attachment_id":"a1","file_id":"` + fileA + `","message_id":"m1","conversation_id":"c1"}]}`,
	}
	Host.TxResults = []string{TxAuto}

	// Room for one call and not for a second.
	err := clearMarkedAttachments("k", storageT0+40*1000)

	if !errors.Is(err, errMoreOwed) {
		t.Fatalf("more owed; got %v", err)
	}
	// MUTATION: the release after the loop skipped on a stop — the quota
	// drops and the rows are announced only when a whole clear completes.
	CommitWith(t, "'attachment.freed'", "SET unpinned_at = COALESCE", "clearing_key = NULL")
}

func TestClearMarkedAttachments_aRunWithNoBudgetCallsNothingButRecordsWhatNeedsNoCall(t *testing.T) {
	slowStorage(t, 200)
	Host.QueryResults = []string{
		markedRows(
			`{"attachment_id":"a1","file_id":"`+fileA+`","shared":1}`, // another holds it: released with no call
			markedRow1("a2", fileB)),
		`{"rows":[]}`,
	}

	err := clearMarkedAttachments("k", 0)

	// MUTATION: a zero deadline read as no limit — a request's drain would
	// call the storage network.
	if !errors.Is(err, errMoreOwed) || len(Host.HTTPCalls) != 0 {
		t.Fatalf("no call, more owed; err=%v calls=%v", err, Host.HTTPCalls)
	}
	if got := argsExecuted("SET unpinned_at"); got != `["a1"]` {
		t.Fatalf("the shared file's row recorded, the other left; got %s", got)
	}
}

func TestClearMarkedAttachments_aThumbnailReleasedIsRecordedAtOnceAndNeverUnpinnedAgain(t *testing.T) {
	// First run: the thumbnail's unpin succeeds, the file's is refused.
	slowStorage(t, 200, 500)
	Host.QueryResults = []string{
		markedRows(`{"attachment_id":"a1","file_id":"` + fileA + `","shared":0,"thumbnail_file_id":"` + fileT + `","thumb_shared":0}`),
		`{"rows":[]}`,
	}

	err := clearMarkedAttachments("k", roomyDeadline())

	if err == nil || errors.Is(err, errMoreOwed) {
		t.Fatalf("the file's refusal is a failure; got %v", err)
	}
	if len(Host.HTTPCalls) != 2 || !strings.Contains(Host.HTTPCalls[0].URL, fileT) || !strings.Contains(Host.HTTPCalls[1].URL, fileA) {
		t.Fatalf("the thumbnail first, then the file; got %v", Host.HTTPCalls)
	}
	// MUTATION: both recorded together at the end — a run that fails (or is
	// killed) after the first unpin repeats it on every run.
	if got := argsExecuted("SET thumbnail_unpinned_at"); got != `["a1"]` {
		t.Fatalf("the thumbnail recorded the moment its unpin succeeded; got %s", got)
	}
	if Executed("SET unpinned_at") {
		t.Fatalf("the row is not released while its file is pinned; executes %v", Host.Executes)
	}
	if !Executed("SET unpin_failures = unpin_failures + 1") {
		t.Fatalf("the refused file counted; executes %v", Host.Executes)
	}

	// The next run reads the thumbnail as recorded: one call, the file's.
	slowStorage(t, 200)
	Host.QueryResults = []string{
		markedRows(`{"attachment_id":"a1","file_id":"` + fileA + `","shared":0,"thumbnail_file_id":"` + fileT + `","thumb_shared":0,"thumbnail_unpinned_at":1800000000000}`),
		`{"rows":[]}`,
	}
	if err := clearMarkedAttachments("k", roomyDeadline()); err != nil {
		t.Fatal(err)
	}
	// MUTATION: the recorded thumbnail unpinned again — nothing done is ever
	// done twice.
	if len(Host.HTTPCalls) != 1 || !strings.Contains(Host.HTTPCalls[0].URL, fileA) || Executed("SET thumbnail_unpinned_at") {
		t.Fatalf("only the file is unpinned; got %v", Host.HTTPCalls)
	}
	if got := argsExecuted("SET unpinned_at"); got != `["a1"]` {
		t.Fatalf("the row released once both are; got %s", got)
	}
}

func TestClearMarkedAttachments_aBudgetStopBetweenTheThumbnailAndTheFileKeepsTheThumbnailRecorded(t *testing.T) {
	slowStorage(t, 200)
	Host.QueryResults = []string{
		markedRows(`{"attachment_id":"a1","file_id":"` + fileA + `","shared":0,"thumbnail_file_id":"` + fileT + `","thumb_shared":0}`),
		`{"rows":[]}`,
	}

	err := clearMarkedAttachments("k", storageT0+40*1000) // room for one call

	if !errors.Is(err, errMoreOwed) || len(Host.HTTPCalls) != 1 {
		t.Fatalf("the thumbnail unpinned, then a stop; err=%v calls=%v", err, Host.HTTPCalls)
	}
	if argsExecuted("SET thumbnail_unpinned_at") != `["a1"]` || Executed("SET unpinned_at") {
		t.Fatalf("the thumbnail recorded, the row not released; executes %v", Host.Executes)
	}
}

func TestReleaseReplacedAvatars_stopsWhenTheDeadlineLeavesNoRoomForACall(t *testing.T) {
	ResetHost()
	Host.ClockMs = storageT0
	Host.QueryResults = []string{`{"rows":[{"cid":"` + cidA + `"}]}`}

	// MUTATION: the avatar release unbounded in time — it waits on the storage
	// network as the clearing did.
	if err := releaseReplacedAvatars("user:u1", storageT0+10*1000); !errors.Is(err, errMoreOwed) {
		t.Fatalf("no room for a 28 s call in 10 s: more owed; got %v", err)
	}
	if len(Host.Queries) != 1 || len(Host.HTTPCalls) != 0 {
		t.Fatalf("nothing asked, nothing called; queries=%v calls=%v", Host.Queries, Host.HTTPCalls)
	}
}

func TestSweepOwed_runsAJobWithinItsOwnDeadlineAndGivesTheAttemptBackWhenItStops(t *testing.T) {
	slowStorage(t, 200, 200, 200)
	Host.RowsAffected = 1
	Host.QueryResults = []string{
		`{"rows":[{"change_key":"k1","stuck":0}]}`,
		`{"rows":[{"part":"","topic":"job","kind":"job","event_type":"storage.clear-attachments","data":"null","ids":"null"}]}`,
		markedRows(markedRow1("a1", fileA), markedRow1("a2", fileB), markedRow1("a3", fileC)),
		`{"rows":[]}`,
	}

	drained, failed, err := SweepOwed(30000, 25)

	// MUTATION: the sweep passing no deadline — its jobs never run and a
	// clearing is never freed (a failure seen for real, the other way round).
	if err != nil || drained != 1 || failed != 0 {
		t.Fatalf("a share done and not a failure; drained=%d failed=%d err=%v", drained, failed, err)
	}
	// 60 s less the 5 s reserve from the sweep's own start: two 26 s calls.
	if len(Host.HTTPCalls) != 2 {
		t.Fatalf("two calls fit the sweep's budget; got %v", Host.HTTPCalls)
	}
	// A stop for budget gives the attempt back and keeps the job's row.
	if !Executed("SET attempts = MAX(attempts - 1, 0)") || Executed("DELETE FROM fanout_owed WHERE change_key = ? AND part = ? AND kind = 'job'") {
		t.Fatalf("attempt given back, job kept; executes %v", Host.Executes)
	}
}

// A clearing keeps the rows it frees. The row of a released file is
// recorded released (`unpinned_at`) — as a retention release records it — and
// its mark cleared, in the one commit that announces `attachment.freed`; it is
// never deleted, so a device offline past the events' 7 days still learns of it
// from the catch-up pages and the sender's own original stays protected.
func TestClearMarkedAttachments_bug903_releasedRowsAreKeptRecordedReleasedAndAnnouncedOnce(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`{"rows":[]}`, // nothing left to unpin
		`{"rows":[{"attachment_id":"a1","file_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","message_id":"m1","conversation_id":"c1"},
		          {"attachment_id":"a0","file_id":null,"message_id":"m0","conversation_id":"c1"}]}`,
	}
	Host.TxResults = []string{TxAuto}

	if err := clearMarkedAttachments("k", roomyDeadline()); err != nil {
		t.Fatal(err)
	}

	ops := CommitWith(t, "attachment.freed", "SET unpinned_at = COALESCE")
	for _, op := range ops {
		// MUTATION: the row deleted again — the sender's original loses its
		// protection and a device offline too long never learns of the release.
		if strings.Contains(op.SQL, "DELETE FROM message_attachments") {
			t.Fatalf("a freed row is kept, never deleted; got %s", op.SQL)
		}
	}
	var releases, announced int
	for _, op := range ops {
		if strings.Contains(op.SQL, "UPDATE message_attachments") {
			releases++
			// MUTATION: the mark left on the row — the next run, or the next
			// clearing, reads it as owed and announces it again.
			if !strings.Contains(op.SQL, "clearing_key = NULL") {
				t.Fatalf("the release clears the mark; got %s", op.SQL)
			}
			// MUTATION: no key in the condition — a release of another
			// clearing's row, or of one a racing run already released.
			if !strings.Contains(op.SQL, "AND clearing_key = ?") {
				t.Fatalf("only a row this clearing still marks; got %s", op.SQL)
			}
		}
		if strings.Contains(op.SQL, "'attachment.freed'") {
			announced++
		}
	}
	// Both rows are released; only a1, whose file was on the network, is announced.
	if releases != 2 || announced != 1 {
		t.Fatalf("two released, one announced; got %d released, %d announced", releases, announced)
	}
	if Executed("DELETE FROM message_attachments") {
		t.Fatalf("nothing deleted; executes %v", Host.Executes)
	}
}

// A change that ends what its owner shows owes the release without comparing
// two values: a deleted group has no new avatar to compare.
func TestJobs_oweReleaseIsOwedWhateverTheAvatarWas(t *testing.T) {
	w := ClientWrite{op: "t", key: "k"}
	ops := w.OweRelease("conversation:g1")
	// MUTATION: OweRelease behind the old/new comparison — a group deleted
	// owes nothing.
	if len(ops) != 1 || !strings.Contains(ops[0].SQL, "INSERT INTO fanout_owed") {
		t.Fatalf("owes the job; got %v", ops)
	}
	if got := fmt.Sprint(ops[0].Args); !strings.Contains(got, `{"owner":"conversation:g1"}`) || !strings.Contains(got, JobUnpinSuperseded) {
		t.Fatalf("the job names the group; got %s", got)
	}
}

// The job of a deleted group, run: its avatar file is unpinned and its claim
// dropped, though the group's row still names the file.
func TestJobs_aDeletedGroupsAvatarIsReleasedByTheSameJob(t *testing.T) {
	slowStorage(t, 200)
	Host.QueryResults = []string{
		`{"rows":[{"part":"conversation:g1","topic":"job","kind":"job","event_type":"storage.unpin-superseded","data":"{\"owner\":\"conversation:g1\"}","ids":"null"}]}`,
		`{"rows":[{"cid":"` + cidA + `"}]}`,         // claimed, shown by no live group
		`{"rows":[{"owned":1,"shows":0,"used":0}]}`, // nobody else holds it
	}
	Host.ExecuteResults = []string{`{"rows_affected":1}`, `{"rows_affected":1}`}

	if err := DrainOwedUpTo("k", 0, roomyDeadline()); err != nil {
		t.Fatal(err)
	}

	// MUTATION: a deleted group still read as showing its file (the read
	// is SQL-vector-tested; here the job's reaction): the unpin skipped.
	if len(Host.HTTPCalls) != 1 || !strings.Contains(Host.HTTPCalls[0].URL, cidA) {
		t.Fatalf("the avatar file unpinned; calls %v", Host.HTTPCalls)
	}
	if !Executed("DELETE FROM avatar_files") || !Executed("DELETE FROM fanout_owed") {
		t.Fatalf("the claim dropped and the job done; executes %v", Host.Executes)
	}
}

// A deleted group shows nothing and holds nothing, in every question the job
// asks: the statements name the deletion where a group's avatar is
// read. EXECUTED in tests/specs/avatar-files-sql.test.ts.
func TestJobs_aDeletedGroupIsNotShowingOrHoldingItsAvatar(t *testing.T) {
	// MUTATION: either clause without `c.deleted_at IS NULL` — a deleted
	// group's file is never released, or counts as held by the group.
	if n := strings.Count(ownerShowsSQL(`x`, `y`), "c.deleted_at IS NULL"); n != 1 {
		t.Fatalf("ownerShowsSQL ignores a deleted group; got %d", n)
	}
	if n := strings.Count(avatarInUseSQL(`x`), "c.deleted_at IS NULL"); n != 1 {
		t.Fatalf("avatarInUseSQL ignores a deleted group; got %d", n)
	}
}
