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

// The delete is the stored file's own route, under the storage key's session;
// deleted (200), being deleted (202) and the answer that names the file as gone
// are done, anything else keeps the claim — a bare 404 above all.
func TestDeleteStoredFile_theFilesRouteAndWhatDone(t *testing.T) {
	for name, c := range map[string]struct {
		status    int
		body      string
		immediate bool
		ok        bool
	}{
		"deleted":         {200, `{}`, false, true},
		"deleted at once": {200, `{}`, true, true},
		"being deleted":   {202, `{}`, true, true},
		"named gone":      {404, goneBody, true, true},
		// MUTATION: any 404 read as gone — the claim row deleted on an answer that says
		// nothing of the file (a node-local read), the file stored for good.
		"bare 404":          {404, `{}`, true, false},
		"404 not json":      {404, `404 page not found`, false, false},
		"404 another route": {404, `{"ok":false,"error":{"code":"NOT_FOUND","message":"no such stored-file route","retryable":false}}`, false, false},
		"404 another code":  {404, `{"ok":false,"error":{"code":"FILE_GONE","message":"no such file"}}`, false, false},
		"refused":           {403, `{}`, true, false},
		"unavailable":       {503, `{}`, false, false},
	} {
		slowStorage(t)
		Host.HTTPResults = []string{httpResult(c.status, c.body)}
		err := DeleteStoredFile(storedFile, c.immediate)
		if (err == nil) != c.ok {
			t.Fatalf("%s: err %v", name, err)
		}
		if c.status == 404 && !c.ok && !errors.Is(err, ErrStoredFileNotFoundUnnamed) {
			t.Fatalf("%s: a 404 that names nothing is said by name: %v", name, err)
		}
		call := Host.HTTPCalls[0]
		want := "https://ns.example/v1/storage/files/" + storedFile
		if c.immediate {
			want += "?immediate=true"
		}
		// MUTATION: the old content-id unpin route, or the eviction lost.
		if call.Method != "DELETE" || call.URL != want {
			t.Fatalf("%s: %s %s", name, call.Method, call.URL)
		}
	}
	ResetHost()
	if err := DeleteStoredFile("x?immediate=true", true); err == nil || len(Host.HTTPCalls) != 0 {
		t.Fatal("no value but a file id reaches the URL")
	}
}

// What Orama 0.4.7 answers for a file its registry holds no row of (files_handler.go).
const goneBody = `{"ok":false,"error":{"code":"NOT_FOUND","message":"no such file","retryable":false}}`

func httpResult(status int, body string) string {
	b, _ := json.Marshal(map[string]interface{}{"status": status, "body": body})
	return string(b)
}

func TestStoredFileGoneAnswer_onlyTheWordsThatNameTheFile(t *testing.T) {
	if !StoredFileGoneAnswer(404, goneBody) {
		t.Fatal("the gateway's no such file is gone")
	}
	for name, c := range map[string]struct {
		status int
		body   string
	}{
		"200 with the words": {200, goneBody},
		"410":                {410, goneBody},
		"empty":              {404, ``},
		"no error":           {404, `{"ok":false}`},
		"message only":       {404, `{"error":"no such file"}`},
	} {
		if StoredFileGoneAnswer(c.status, c.body) {
			t.Fatalf("%s: not gone", name)
		}
	}
}
