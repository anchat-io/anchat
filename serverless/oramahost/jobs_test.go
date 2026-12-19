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
// statuses given, taking 26 s of the clock for each — devnet's worst.
func slowStorage(t *testing.T, statuses ...int) {
	t.Helper()
	ResetHost()
	Host.ClockMs = storageT0
	Host.HTTPTakesMs = 26 * 1000
	FileDeleteTakesMs = 26 * 1000
	for _, st := range statuses {
		// A content id's unpin is still a request; a stored file's delete is the host's call.
		Host.HTTPResults = append(Host.HTTPResults, fmt.Sprintf(`{"status":%d,"body":"{}"}`, st))
		if st == 200 {
			FileDeleteSequence = append(FileDeleteSequence, `{"ok":true,"file_id":"{id}","status":"ok"}`)
		} else {
			FileDeleteSequence = append(FileDeleteSequence, `{"error":"down","code":"SERVICE_UNAVAILABLE"}`)
		}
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






func TestReleaseReplacedAvatars_stopsWhenTheDeadlineLeavesNoRoomForACall(t *testing.T) {
	ResetHost()
	Host.ClockMs = storageT0
	Host.QueryResults = []string{`{"rows":[{"cid":"` + cidA + `"}]}`}

	// MUTATION: the avatar release unbounded in time — it waits on the storage
	// network as the clearing did.
	if err := releaseReplacedAvatars("user:u1", storageT0+10*1000); !errors.Is(err, errMoreOwed) {
		t.Fatalf("no room for a 28 s call in 10 s: more owed; got %v", err)
	}
	if len(Host.Queries) != 1 || len(Host.HTTPCalls) != 0 || len(FileDeleteCalls) != 0 {
		t.Fatalf("nothing asked, nothing called; queries=%v calls=%v %v", Host.Queries, Host.HTTPCalls, FileDeleteCalls)
	}
}


// A clearing keeps the rows it frees. The row of a released file is
// recorded released (`unpinned_at`) — as a retention release records it — and
// its mark cleared, in the one commit that announces `attachment.freed`; it is
// never deleted, so a device offline past the events' 7 days still learns of it
// from the catch-up pages and the sender's own original stays protected.
func TestReleaseMarkedAttachments_releasedRowsAreKeptRecordedReleasedQueuedAndAnnouncedOnce(t *testing.T) {
	ResetHost()
	Host.QueryResults = []string{
		`{"rows":[{"attachment_id":"a1","file_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","message_id":"m1","conversation_id":"c1"},
		          {"attachment_id":"a0","file_id":null,"message_id":"m0","conversation_id":"c1"}]}`,
	}
	Host.TxResults = []string{TxAuto}

	if err := releaseMarkedAttachments("k"); err != nil {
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
	// Each row's files are queued in the commit that releases it, before the
	// release clears the mark the queue reads.
	queued := -1
	for i, op := range ops {
		if strings.Contains(op.SQL, "INSERT INTO file_erasures") && queued < 0 {
			queued = i
		}
		if strings.Contains(op.SQL, "clearing_key = NULL") && queued < 0 {
			// MUTATION: the release before the queue — the mark is gone and
			// nothing is queued; the file stays on the network for good.
			t.Fatalf("queued before the release clears the mark; ops %v", ops)
		}
	}
	// MUTATION: no queue in the release's commit — a released file nobody erases.
	if queued < 0 {
		t.Fatalf("the files are queued in the release's commit; ops %v", ops)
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
	if len(ObjectDeleteCalls) != 1 || ObjectDeleteCalls[0] != cidA {
		t.Fatalf("the avatar file unpinned; calls %v", ObjectDeleteCalls)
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

// The clearing's job, run by the sweep, makes no storage call: it releases,
// queues and starts the erase, and is done.
func TestSweepOwed_aClearingJobMakesNoStorageCallAndStartsTheErase(t *testing.T) {
	slowStorage(t)
	Host.RowsAffected = 1
	Host.QueryResults = []string{
		noJobsDue,
		`{"rows":[{"change_key":"k1","stuck":0}]}`,
		`{"rows":[{"part":"","topic":"job","kind":"job","event_type":"storage.clear-attachments","data":"null","ids":"null"}]}`,
		`{"rows":[{"attachment_id":"a1","file_id":"` + fileA + `","message_id":"m1","conversation_id":"c1"}]}`,
	}
	Host.TxResults = []string{TxAuto}

	drained, failed, err := SweepOwed(30000, 25)

	if err != nil || drained != 1 || failed != 0 {
		t.Fatalf("the job done; drained=%d failed=%d err=%v", drained, failed, err)
	}
	// MUTATION: the job deleting the files itself again — one call after another,
	// the user waiting on the slowest.
	if len(FileDeleteCalls) != 0 {
		t.Fatalf("no storage call in the job; got %v", FileDeleteCalls)
	}
	// MUTATION: no kick — the files wait for the eraser's next minute.
	if !publishedTo(EraseKickTopic) {
		t.Fatalf("the erase is started; publishes %v", Host.Publishes)
	}
	if !Executed("DELETE FROM fanout_owed WHERE change_key = ? AND part = ? AND kind = 'job'") {
		t.Fatalf("the job is done; executes %v", Host.Executes)
	}
}

// publishedTo: something was published to `topic`.
func publishedTo(topic string) bool {
	for _, p := range Host.Publishes {
		if p.Topic == topic {
			return true
		}
	}
	return false
}
