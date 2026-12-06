//go:build !wasip1

// A claim's retention expiry unpins only a file nothing else holds — the claim
// ends either way: another account's attachment
// row naming the same cid, a profile, a group avatar. What the function no
// longer does is as much the contract: it reads no message row.
//
// RULE FOR THIS FILE: every case traces to that contract.
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const (
	clock    = int64(1790000000000)
	fileID   = "0123456789abcdef0123456789abcdef"
	thumbID  = "fedcba9876543210fedcba9876543210"
	none     = `{"rows":[]}`
	inUse    = `{"rows":[{"n":1}]}`
	notInUse = `{"rows":[{"n":0}]}`
)

func rows(v ...map[string]interface{}) string {
	if v == nil {
		v = []map[string]interface{}{}
	}
	b, _ := json.Marshal(map[string]interface{}{"rows": v})
	return string(b)
}

// queriesOf is every read of `sql`, with its args.
func queriesOf(sql string) [][]interface{} {
	var out [][]interface{}
	for _, q := range oh.Host.Queries {
		if q.Query == sql {
			var args []interface{}
			_ = json.Unmarshal([]byte(q.Args), &args)
			out = append(out, args)
		}
	}
	return out
}

func logs() string { return strings.Join(oh.Host.Logs, "\n") }

// pruneClaims: one due claim, the in-use answer.
func pruneClaims(t *testing.T, inUseAnswer string) string {
	t.Helper()
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.Secrets["STORAGE_GATEWAY_URL"] = "https://ns.example"
	oh.Host.Secrets["STORAGE_NS_API_KEY"] = "k"
	oh.StorageTokenExchanged(t)
	oh.Host.HTTPResults = []string{`{"status":200,"body":"{}"}`}
	oh.Host.QueryResults = []string{
		rows(map[string]interface{}{"file_id": fileID, "attachment_id": "d1"}),
		inUseAnswer,
	}
	return oh.RunMain(t, main, `{}`)
}

func TestPrune_aFileInUseElsewhereIsNeverUnpinnedButItsClaimEnds(t *testing.T) {
	ack := pruneClaims(t, inUse)

	// MUTATION: the in-use read dropped — another account's file unpinned for
	// this claim's expiry.
	if len(oh.Host.HTTPCalls) != 0 {
		t.Fatalf("a file something else holds stays pinned; got %v", oh.Host.HTTPCalls)
	}
	deleted := 0
	for _, e := range oh.Host.Executes {
		if e.Query == deleteClaimSQL {
			deleted++
		}
	}
	if deleted != 1 || !strings.Contains(ack, `"rows":1`) {
		t.Fatalf("the claim ends all the same; deleted %d, got %s", deleted, ack)
	}
}

func TestPrune_whatItCouldNotTellIsKept(t *testing.T) {
	// The in-use read fails: the claim stays, said, tried next run.
	ack := pruneClaims(t, ``)

	if len(oh.Host.HTTPCalls) != 0 || !strings.Contains(ack, `"kept":1`) {
		t.Fatalf("a claim whose file's use could not be told is kept; got %s", ack)
	}
	if !strings.Contains(logs(), "could not tell whether claim att=d1") {
		t.Fatalf("said, not silent: %s", logs())
	}
}

func TestPrune_aFileNothingElseHoldsIsUnpinned(t *testing.T) {
	ack := pruneClaims(t, notInUse)

	// MUTATION: the content-id unpin route — a stored file is deleted by its id.
	if len(oh.Host.HTTPCalls) != 1 || oh.Host.HTTPCalls[0].Method != "DELETE" ||
		oh.Host.HTTPCalls[0].URL != "https://ns.example/v1/storage/files/"+fileID {
		t.Fatalf("one routine delete of the stored file; got %v", oh.Host.HTTPCalls)
	}
	if !strings.Contains(ack, `"rows":1`) {
		t.Fatalf("one claim reclaimed; got %s", ack)
	}
}

// A claim's row ends only on an answer that names the file as gone: the
// gateway's "no such file" ends it; a 404 that names nothing (a route the node lacks, a proxy, a
// node-local read) keeps it for the next run, said by name.
func TestPrune_onlyANamedGoneEndsTheClaim(t *testing.T) {
	for name, c := range map[string]struct {
		body  string
		ended bool
	}{
		"named gone": {`{"ok":false,"error":{"code":"NOT_FOUND","message":"no such file","retryable":false}}`, true},
		// MUTATION: any 404 read as gone — the claim row goes, the file stays stored for good.
		"bare 404":      {`{}`, false},
		"another route": {`{"ok":false,"error":{"code":"NOT_FOUND","message":"no such stored-file route","retryable":false}}`, false},
	} {
		oh.ResetHost()
		oh.Host.ClockMs = clock
		oh.Host.Secrets["STORAGE_GATEWAY_URL"] = "https://ns.example"
		oh.Host.Secrets["STORAGE_NS_API_KEY"] = "k"
		oh.StorageTokenExchanged(t)
		body, _ := json.Marshal(c.body)
		oh.Host.HTTPResults = []string{`{"status":404,"body":` + string(body) + `}`}
		oh.Host.QueryResults = []string{
			rows(map[string]interface{}{"file_id": fileID, "attachment_id": "d1"}),
			notInUse,
		}
		ack := oh.RunMain(t, main, `{}`)
		deleted := 0
		for _, e := range oh.Host.Executes {
			if e.Query == deleteClaimSQL {
				deleted++
			}
		}
		if (deleted == 1) != c.ended {
			t.Fatalf("%s: claim ended %d times; got %s", name, deleted, ack)
		}
		if !c.ended && (!strings.Contains(ack, `"kept":1`) || !strings.Contains(logs(), "stored_file_404_unnamed")) {
			t.Fatalf("%s: kept and said by name; got %s / %s", name, ack, logs())
		}
	}
}

func TestPrune_aFailedReadIsAnErrorNotNothingToDo(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	// No scripted answer: the claims read fails.
	ack := oh.RunMain(t, main, `{}`)

	// MUTATION: a failed read taken for "no claims due".
	if !strings.Contains(ack, `"ok":false`) {
		t.Fatalf("a read that failed fails the run; got %s", ack)
	}
}

// The function reads no message row. Tier retention and the lost-owner
// pass exempted every archive, and an archive is all the server holds.
func TestPrune_readsNoMessageRowAndReportsNoTierPass(t *testing.T) {
	ack := pruneClaims(t, inUse)

	// MUTATION: the tier pass back — reads of messages and attachments of a
	// conversation kind the server does not hold.
	for _, q := range oh.Host.Queries {
		// (The in-use read of a file looks at the attachment rows naming its cid:
		// that is a question about the file, not a retention read.)
		for _, gone := range []string{"FROM messages", "users u", "ma.pinned_at"} {
			if strings.Contains(q.Query, gone) {
				t.Fatalf("no message row is read: %s", q.Query)
			}
		}
	}
	for _, gone := range []string{`"tiers"`, `"lost_owners"`, "owners_read"} {
		if strings.Contains(ack, gone) {
			t.Fatalf("no %s pass is reported; got %s", gone, ack)
		}
	}
	if len(oh.Host.QueryResults) != 0 {
		t.Fatalf("every list the run reads was fed, none left over: %v", oh.Host.QueryResults)
	}
}

// The statements, as tests/specs/prune-attachments-sql RUNS them against
// db/schema.server.sql (tests/vectors/prune-attachments-ops.json). Regenerate
// after a deliberate change:
// WRITE_PRUNE_ATTACHMENTS_VECTORS=1 go test -run TestPrune_vectors .
func TestPrune_vectors(t *testing.T) {
	out, err := json.MarshalIndent([]map[string]string{
		{"name": "due_claims", "sql": dueClaimsSQL},
		{"name": "delete_claim", "sql": deleteClaimSQL},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join("..", "..", "tests", "vectors", "prune-attachments-ops.json")
	if os.Getenv("WRITE_PRUNE_ATTACHMENTS_VECTORS") == "1" {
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
		t.Fatal("the statements changed: WRITE_PRUNE_ATTACHMENTS_VECTORS=1 go test -run TestPrune_vectors .")
	}
}

// A file is a claim. Due — released by its uploader, or past
// its retention — it is reclaimed: its thumbnail, its file, then the claim row.
// A released claim is a privacy delete (immediate); an expired one a routine
// unpin. A file held elsewhere stays pinned; only the claim goes.
func TestPrune_dueClaimsAreReclaimed(t *testing.T) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.Secrets["STORAGE_GATEWAY_URL"] = "https://ns.example"
	oh.Host.Secrets["STORAGE_NS_API_KEY"] = "k"
	oh.StorageTokenExchanged(t)
	oh.Host.HTTPResults = []string{`{"status":200,"body":"{}"}`, `{"status":200,"body":"{}"}`, `{"status":200,"body":"{}"}`}
	// A video's frame is a claim of its own, released with its file.
	released := map[string]interface{}{"file_id": fileID, "attachment_id": "d1", "released_min": 5}
	releasedThumb := map[string]interface{}{"file_id": thumbID, "attachment_id": "d1t", "released_min": 5}
	expired := map[string]interface{}{"file_id": "22223333444455556666777788889999", "attachment_id": "d2"}
	held := map[string]interface{}{"file_id": "33334444555566667777888899990000", "attachment_id": "d3"}
	oh.Host.QueryResults = []string{
		rows(released, releasedThumb, expired, held),
		notInUse, // d1's file
		notInUse, // d1t, the thumbnail
		notInUse, // d2's file
		inUse,    // d3's file is held elsewhere
	}
	ack := oh.RunMain(t, main, `{}`)

	if r := queriesOf(dueClaimsSQL); len(r) != 1 || r[0][0] != float64(clock/60000) || r[0][1] != "" {
		t.Fatalf("the claims due at the run's minute, from the start: %v", r)
	}
	if len(oh.Host.HTTPCalls) != 3 {
		t.Fatalf("three unpins: d1's file, d1t's thumbnail, d2's file; got %v", oh.Host.HTTPCalls)
	}
	// MUTATION: a released claim unpinned on the slow sweep — a recipient still
	// downloads a file its sender deleted for everyone.
	if !strings.Contains(oh.Host.HTTPCalls[0].URL, fileID+"?immediate=true") ||
		!strings.Contains(oh.Host.HTTPCalls[1].URL, thumbID+"?immediate=true") {
		t.Fatalf("each released claim's object, at once: %v", oh.Host.HTTPCalls)
	}
	// MUTATION: an expiry asked as a privacy delete — needless cluster-wide work.
	if strings.Contains(oh.Host.HTTPCalls[2].URL, "immediate") {
		t.Fatalf("an expired claim is a routine unpin: %s", oh.Host.HTTPCalls[2].URL)
	}
	deleted := 0
	for _, e := range oh.Host.Executes {
		if e.Query == deleteClaimSQL {
			deleted++
		}
	}
	// MUTATION: the claim kept after its unpin — reclaimed again every run, and
	// counted in its uploader's quota for good.
	if deleted != 4 || !strings.Contains(ack, `"claims":{"batches":`) || !strings.Contains(ack, `"rows":4`) {
		t.Fatalf("every claim ended, the held file left pinned; deleted %d, got %s", deleted, ack)
	}
}
