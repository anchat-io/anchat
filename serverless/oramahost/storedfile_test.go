//go:build !wasip1

package oramahost

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

const storedFile = "0123456789abcdef0123456789abcdef"

// A file id is what Orama issues, 16 random bytes in lower-case hex, and nothing
// else: it is pasted into the delete's URL. Disjoint from a content id, so no
// attachment is ever an avatar's file.
func TestValidFileID_isTheGatewaysShapeAlone(t *testing.T) {
	for _, ok := range []string{storedFile, strings.Repeat("f", 32)} {
		if !ValidFileID(ok) {
			t.Fatalf("%q is a file id", ok)
		}
	}
	// MUTATION: any hex, any length, upper case, or a content id accepted.
	for _, bad := range []string{"", storedFile[:31], storedFile + "0", strings.ToUpper(storedFile),
		"0123456789abcdef0123456789abcdeg", "../files/" + storedFile[:23], "QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ",
		"bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy"} {
		if ValidFileID(bad) {
			t.Fatalf("%q is no file id", bad)
		}
		if ValidCID(bad) && ValidFileID(bad) {
			t.Fatalf("%q is both", bad)
		}
	}
	if ValidCID(storedFile) {
		t.Fatal("a file id is never a content id")
	}
}

// What storage_file_stat answers is kept apart: a file and
// its state, a file the namespace does not hold (final), one held and not seen
// on this node yet (retried), and a failure (retried). Never "measured" on a
// failed stat.
func TestStorageFileStat_eachAnswerIsItsOwnFact(t *testing.T) {
	for name, c := range map[string]struct {
		script  func()
		outcome StatOutcome
		state   string
		bytes   int64
	}{
		"complete":  {func() { FileStoredAs(storedFile, "complete", 8192) }, StatMeasured, "complete", 8192},
		"uploading": {func() { FileStoredAs(storedFile, "uploading", 8192) }, StatMeasured, "uploading", 8192},
		"not held":  {func() { FileStatRefusedAs(storedFile, "NOT_FOUND") }, StatNotHeld, "", 0},
		// A code Orama does not send for a file: a failure, retried.
		"unknown code": {func() { FileStatRefusedAs(storedFile, "FILE_NOT_VISIBLE") }, StatFailed, "", 0},
		"unavailable":  {func() { FileStatRefusedAs(storedFile, "SERVICE_UNAVAILABLE") }, StatFailed, "", 0},
		"no answer":    {func() {}, StatFailed, "", 0},
		"another file": {func() {
			FileStoredAs(storedFile, "complete", 1)
			FileStats[storedFile] = strings.Replace(FileStats[storedFile], storedFile, strings.Repeat("a", 32), 1)
		}, StatFailed, "", 0},
		"no size": {func() {
			FileStats = map[string]string{storedFile: `{"file_id":"` + storedFile + `","state":"complete"}`}
		}, StatFailed, "", 0},
		"empty":         {func() { FileStoredAs(storedFile, "complete", 0) }, StatFailed, "", 0},
		"unknown state": {func() { FileStoredAs(storedFile, "deleting", 8192) }, StatFailed, "", 0},
		"not json":      {func() { FileStats = map[string]string{storedFile: `nope`} }, StatFailed, "", 0},
	} {
		ResetHost()
		c.script()
		got := StorageFileStat(storedFile)
		// MUTATION: each mapping collapsed into another (a refusal read as a
		// size of 0, an unknown code read as final, a failure as measured).
		if got.Outcome != c.outcome || got.State != c.state || got.Bytes != c.bytes {
			t.Fatalf("%s: got %+v", name, got)
		}
	}
	// A value that is no file id is never sent to the host.
	ResetHost()
	if got := StorageFileStat("QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ"); got.Outcome != StatNotHeld || len(FileStatCalls) != 0 {
		t.Fatalf("a content id is no file of ours, unasked: %+v calls %v", got, FileStatCalls)
	}
}

func TestAckStoredFileSizeIs_refusesByName(t *testing.T) {
	for name, c := range map[string]struct {
		script func()
		ok     bool
		want   string
		final  bool
	}{
		"equal":        {func() { FileStoredAs(storedFile, "complete", 8192) }, true, "", false},
		"larger":       {func() { FileStoredAs(storedFile, "complete", 8193) }, false, `"reason":"stored_size_differs"`, true},
		"smaller":      {func() { FileStoredAs(storedFile, "complete", 4096) }, false, `"reason":"stored_size_differs"`, true},
		"incomplete":   {func() { FileStoredAs(storedFile, "uploading", 8192) }, false, `"reason":"stored_file_incomplete"`, false},
		"not held":     {func() { FileStatRefusedAs(storedFile, "NOT_FOUND") }, false, `"reason":"file_not_stored"`, true},
		"unknown code": {func() { FileStatRefusedAs(storedFile, "FILE_NOT_VISIBLE") }, false, `"retryable":true`, false},
		"failed":       {func() {}, false, `"retryable":true`, false},
	} {
		ResetHost()
		c.script()
		var ok bool
		ack := RunMain(t, func() { ok = AckStoredFileSizeIs(storedFile, 8192, "file") }, "")
		if ok != c.ok || (c.want != "" && !strings.Contains(ack, c.want)) {
			t.Fatalf("%s: ok=%v ack=%s", name, ok, ack)
		}
		// MUTATION: an upload not completed taken as a match, or as final.
		if !c.ok && strings.Contains(ack, `"retryable":false`) != c.final {
			t.Fatalf("%s: final=%v: %s", name, c.final, ack)
		}
	}
}

// The public group's mint: file-bound caps of that file, with no expiry, and
// nothing else read as caps.
func TestStorageFileFetchCapMint_onlyFileBoundCapsOfThatFile(t *testing.T) {
	ResetHost()
	caps, ok := StorageFileFetchCapMint(storedFile, 2)
	if !ok || len(caps) != 2 || caps[0].Token == "" {
		t.Fatalf("two caps; got %v %v", caps, ok)
	}
	if c := Host.FileFetchCapMints; len(c) != 1 || c[0].FileID != storedFile || c[0].Count != 2 || c[0].Lifetime != "file" {
		t.Fatalf("asked for the file's own lifetime; got %+v", c)
	}
	ResetHost()
	Host.RejectFileFetchCapMints = map[string]bool{storedFile: true}
	if _, ok := StorageFileFetchCapMint(storedFile, 2); ok {
		t.Fatal("a refused mint is no caps")
	}
	ResetHost()
	if _, ok := StorageFileFetchCapMint("QmXUHCgwvfSYyvrgBastAL6hykSqQd7ygU5xjHBwkMwptZ", 2); ok || len(Host.FileFetchCapMints) != 0 {
		t.Fatal("a content id is never minted for")
	}
}

func TestStorageFileFetchCapMint_refusesAnAnswerThatIsNotFileBound(t *testing.T) {
	for name, raw := range map[string]string{
		"another file":   `{"file_id":"` + strings.Repeat("a", 32) + `","lifetime":"file","caps":[{"token":"t","expires_at":null}]}`,
		"a ttl cap":      `{"file_id":"` + storedFile + `","lifetime":"file","caps":[{"token":"t","expires_at":1800000000}]}`,
		"no lifetime":    `{"file_id":"` + storedFile + `","caps":[{"token":"t","expires_at":null}]}`,
		"fewer caps":     `{"file_id":"` + storedFile + `","lifetime":"file","caps":[]}`,
		"an empty token": `{"file_id":"` + storedFile + `","lifetime":"file","caps":[{"token":"","expires_at":null}]}`,
	} {
		if _, ok := fileCapsOf(storedFile, 1, raw); ok {
			// MUTATION: a cap of another file, or one that expires, sealed into
			// a body that promises the file's lifetime.
			t.Fatalf("%s: refused", name)
		}
	}
	if caps, ok := fileCapsOf(storedFile, 1, `{"file_id":"`+storedFile+`","lifetime":"file","caps":[{"id":"i","token":"t","revoke_key":"r","expires_at":null}]}`); !ok || caps[0].Token != "t" {
		t.Fatal("a file-bound cap of the file is read")
	}
}

// The delete is the host's storage_file_delete, asked with the file id alone: no key, session or
// HTTP route. Deleted ("ok"), being deleted ("deleting") and NOT_FOUND (the cluster-wide registry
// holds no such file of the namespace) are done; anything else keeps the claim.
func TestDeleteStoredFile_theHostCallAndWhatDone(t *testing.T) {
	for name, c := range map[string]struct {
		raw string
		ok  bool
	}{
		"deleted": {`{"ok":true,"file_id":"` + storedFile + `","status":"ok","evicted":"pending"}`, true},
		// Its rows are gone: nothing can ask again; said at error, not a failure.
		"not evicted": {`{"ok":true,"file_id":"` + storedFile + `","status":"ok","evicted":"skipped"}`, true},
		"shared":      {`{"ok":true,"file_id":"` + storedFile + `","status":"ok","evicted":"shared"}`, true},
		// MUTATION: a privacy delete answered without a word on eviction read as done.
		"no word on eviction": {`{"ok":true,"file_id":"` + storedFile + `","status":"ok"}`, false},
		"being deleted":       {`{"ok":true,"file_id":"` + storedFile + `","status":"deleting"}`, true},
		"not found":           {`{"error":"no such file","code":"NOT_FOUND"}`, true},
		// MUTATION: a refusal read as deleted — the claim ends, the file stays stored.
		"forbidden":   {`{"error":"needs storage:write","code":"FORBIDDEN"}`, false},
		"unavailable": {`{"error":"down","code":"SERVICE_UNAVAILABLE"}`, false},
		"rate":        {`{"error":"too many","code":"RATE_LIMITED"}`, false},
		// MUTATION: an answer without a code read as deleted.
		"another file":   {`{"ok":true,"file_id":"other","status":"ok"}`, false},
		"another status": {`{"ok":true,"file_id":"` + storedFile + `","status":"kept"}`, false},
		"not ok":         {`{"ok":false,"file_id":"` + storedFile + `","status":"ok"}`, false},
		"not json":       {`nope`, false},
		"no answer":      {``, false},
	} {
		ResetHost()
		FileDeleteAnswers(storedFile, c.raw)
		err := DeleteStoredFile(storedFile, true)
		if (err == nil) != c.ok {
			t.Fatalf("%s: err %v", name, err)
		}
		// MUTATION: the HTTP route back — a key and an attested session the namespace's
		// functions do not have.
		if len(FileDeleteCalls) != 1 || FileDeleteCalls[0] != storedFile || len(Host.HTTPCalls) != 0 {
			t.Fatalf("%s: one host call, no HTTP; got %v / %v", name, FileDeleteCalls, Host.HTTPCalls)
		}
	}
	ResetHost()
	if err := DeleteStoredFile("x?immediate=true", true); err == nil || len(FileDeleteCalls) != 0 {
		t.Fatal("no value but a file id reaches the host")
	}
}

func TestDeleteStoredFile_beingDeletedWithEvictionSkippedIsSaid(t *testing.T) {
	ResetHost()
	FileDeleteAnswers(storedFile, `{"ok":true,"file_id":"`+storedFile+`","status":"deleting","evicted":"skipped"}`)
	if err := DeleteStoredFile(storedFile, true); err != nil {
		t.Fatalf("the file goes; err %v", err)
	}
	// MUTATION: a privacy delete whose blocks may stay, passed in silence or at info.
	if !saidAtError("evicted=skipped") {
		t.Fatalf("said at error; logs %v", Host.Logs)
	}
}

func httpResult(status int, body string) string {
	b, _ := json.Marshal(map[string]interface{}{"status": status, "body": body})
	return string(b)
}

// The host's per-invocation cap is a stop, not a failure: RATE_LIMITED says the call was not made.
func TestDeleteStoredFile_theInvocationsCapIsAStopNotAFailure(t *testing.T) {
	ResetHost()
	FileDeleteRefusedAs(storedFile, "RATE_LIMITED")
	// MUTATION: the cap read as an ordinary failure — a healthy row backed off, a job given up.
	if err := DeleteStoredFile(storedFile, true); !errors.Is(err, ErrStorageCallsSpent) {
		t.Fatalf("the cap is said by name; got %v", err)
	}
	ResetHost()
	FileDeleteRefusedAs(storedFile, "SERVICE_UNAVAILABLE")
	if err := DeleteStoredFile(storedFile, true); err == nil || errors.Is(err, ErrStorageCallsSpent) {
		t.Fatalf("any other refusal is a failure; got %v", err)
	}
}

// A privacy delete evicts the blocks at once; any other delete leaves them to the cluster's
// collection. The export asked is the only thing that tells the two apart on the host.
func TestDeleteStoredFile_immediateAsksTheEvictingExport(t *testing.T) {
	for _, immediate := range []bool{true, false} {
		ResetHost()
		if err := DeleteStoredFile(storedFile, immediate); err != nil {
			t.Fatalf("immediate=%t: %v", immediate, err)
		}
		// MUTATION: every delete sent to storage_file_delete — a privacy delete leaves the
		// blocks on the nodes until the cluster's collection.
		if len(FileDeleteImmediate) != 1 || FileDeleteImmediate[0] != immediate {
			t.Fatalf("immediate=%t: asked %v", immediate, FileDeleteImmediate)
		}
	}
}

func TestUnpinCID_immediateAsksTheEvictingExport(t *testing.T) {
	cid := "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG"
	for _, immediate := range []bool{true, false} {
		ResetHost()
		if err := UnpinCID(cid, immediate); err != nil {
			t.Fatalf("immediate=%t: %v", immediate, err)
		}
		// MUTATION: every unpin sent to storage_delete.
		if len(ObjectDeleteImmediate) != 1 || ObjectDeleteImmediate[0] != immediate {
			t.Fatalf("immediate=%t: asked %v", immediate, ObjectDeleteImmediate)
		}
	}
}

func TestDeleteStoredFiles_boundsItsInputBeforeTheHost(t *testing.T) {
	ResetHost()
	many := make([]string, MaxFilesPerDelete+1)
	for i := range many {
		many[i] = storedFile
	}
	// MUTATION: no bound — an empty or oversized call the host refuses, counted
	// as a failure of every file; a value that is not a file id handed on.
	for _, ids := range [][]string{nil, many, {storedFile, "x?immediate=true"}} {
		if _, err := DeleteStoredFiles(ids, true); err == nil {
			t.Fatalf("refused: %d ids", len(ids))
		}
	}
	if len(FileDeleteManyCalls) != 0 {
		t.Fatalf("no call; %v", FileDeleteManyCalls)
	}
}

func TestDeleteStoredFiles_eachAnswerItsOutcome(t *testing.T) {
	for name, c := range map[string]struct {
		item      string
		immediate bool
		want      EraseOutcome
	}{
		"gone":             {`{"error":"no such file","code":"NOT_FOUND"}`, true, Erased},
		"routine ok":       {`{"ok":true,"status":"ok"}`, false, Erased},
		"routine deleting": {`{"ok":true,"status":"deleting"}`, false, Erased},
		"privacy evicting": {`{"ok":true,"status":"ok","evicted":"pending"}`, true, Erased},
		"privacy skipped":  {`{"ok":true,"status":"ok","evicted":"skipped"}`, true, ErasedUnevicted},
		"privacy shared":   {`{"ok":true,"status":"ok","evicted":"shared"}`, true, ErasedShared},
		"privacy deleting": {`{"ok":true,"status":"deleting","evicted":"pending"}`, true, EraseAgain},
		"privacy no word":  {`{"ok":true,"status":"ok"}`, true, EraseFailed},
		"refused":          {`{"error":"down","code":"SERVICE_UNAVAILABLE"}`, true, EraseFailed},
		"another status":   {`{"ok":true,"status":"kept"}`, false, EraseFailed},
	} {
		ResetHost()
		FileDeleteAnswers(storedFile, c.item)
		got, err := DeleteStoredFiles([]string{storedFile}, c.immediate)
		// MUTATION: any row of the outcome table read as another.
		if err != nil || len(got) != 1 || got[0].Outcome != c.want || got[0].FileID != storedFile {
			t.Fatalf("%s: got %+v err %v", name, got, err)
		}
	}
	ResetHost()
	FileDeleteManyAnswers = []string{`{"error":"too many","code":"RATE_LIMITED"}`}
	// MUTATION: a call never made counted as failed.
	if _, err := DeleteStoredFiles([]string{storedFile}, true); !errors.Is(err, ErrStorageCallsSpent) {
		t.Fatalf("spent; %v", err)
	}
}
