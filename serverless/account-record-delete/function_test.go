//go:build !wasip1

// account-record.delete: compare-and-set on the version;
// gone already is done, said apart. Executed by account-records-sql.test.ts.
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var rid = strings.Repeat("a", 32)

func asDevice() {
	oh.CallerOfDevice()
	oh.Host.ClockMs = 1790000000000
	oh.Host.QueryResults = append(oh.Host.QueryResults, oh.NoRecord)
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`, oh.TxAuto}
}

var (
	tombA = strings.Repeat("1", 64)
	tombB = strings.Repeat("2", 64)
)

func delOf(digest string) string {
	return `{"record_id":"` + rid + `","expected_version":2,"record_digest":"` + digest + `"}`
}

var del = delOf(tombA)

func TestDelete_isOneCommitWithItsEvent(t *testing.T) {
	asDevice()
	out := oh.RunMain(t, main, del)
	if !strings.Contains(out, `"deleted":true`) {
		t.Fatalf("deleted: %s", out)
	}
	ops := oh.CommitWith(t, "DELETE FROM account_records", "INSERT INTO events")
	// MUTATION: the delete unconditioned on the version — a stale device
	// deletes a record another device just rewrote.
	if !strings.Contains(oh.SQLOf(ops, "DELETE FROM account_records"), "version = ?") ||
		!strings.Contains(oh.ArgsOf(ops, "INSERT INTO events"), `"deleted":true`) {
		t.Fatalf("held to the version, the event says deleted: %v", ops)
	}
	oh.ResetHost()
	if out := oh.RunMain(t, main, `{"record_id":"`+rid+`","expected_version":0,"record_digest":"`+tombA+`"}`); !strings.Contains(out, `"reason":"expected_version"`) {
		t.Fatalf("a delete names a version: %s", out)
	}
	oh.ResetHost()
	if out := oh.RunMain(t, main, `{"record_id":"`+rid+`","expected_version":2}`); !strings.Contains(out, `"reason":"record_digest"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a delete names the tombstone it removes: %s", out)
	}
}

// recordKeyRead is the record key the run read its write's record under.
func recordKeyRead(t *testing.T) string {
	t.Helper()
	for _, q := range oh.Host.Queries {
		if strings.Contains(q.Query, "FROM idempotency_log WHERE key = ?") {
			return q.Args
		}
	}
	t.Fatal("the run read no write record")
	return ""
}

// Delete, create again, delete again at the SAME version — the
// second delete is another tombstone, another request, and runs; the first
// sent again is answered from its record.
func TestDelete_deleteRecreateDeleteAtOneVersionIsTwoRequests(t *testing.T) {
	asDevice()
	oh.RunMain(t, main, delOf(tombA))
	first := recordKeyRead(t)
	oh.ResetHost()
	asDevice()
	out := oh.RunMain(t, main, delOf(tombB))
	second := recordKeyRead(t)
	// MUTATION: the key back to the record and the version alone — the second
	// delete is answered "done" from the first's record and the row stands.
	if first == second || !strings.Contains(out, `"deleted":true`) {
		t.Fatalf("two tombstones at one version are two deletes: %s / %s: %s", first, second, out)
	}
	if want := oh.RecordKey("account-record.delete", "user-1", oh.RequestKey(rid, "2", tombB)); !strings.Contains(second, want) {
		t.Fatalf("the key is the record, the version and the tombstone's digest: %s", second)
	}
	oh.CommitWith(t, "DELETE FROM account_records")

	oh.ResetHost()
	oh.CallerOfDevice()
	v := int64(2)
	oh.Host.QueryResults = append(oh.Host.QueryResults, oh.RecordedRow(t,
		request{RecordID: rid, ExpectedVersion: &v, RecordDigest: tombA}, true, 5, `{"result":{"deleted":true}}`),
		oh.NothingOwed)
	if out := oh.RunMain(t, main, delOf(tombA)); !strings.Contains(out, `"deleted":true`) ||
		strings.Contains(out, "request_key_reused") || strings.Contains(strings.Join(oh.Host.TxOps, " "), "account_records") {
		t.Fatalf("the same delete sent again is answered as it was: %s", out)
	}
}

func TestDelete_vectors(t *testing.T) {
	asDevice()
	oh.RunMain(t, main, del)
	var batch struct {
		Ops json.RawMessage `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[len(oh.Host.TxOps)-1]), &batch); err != nil {
		t.Fatal(err)
	}
	out, _ := json.MarshalIndent([]map[string]interface{}{{"name": "delete v2", "ops": batch.Ops}}, "", "  ")
	path := filepath.Join("..", "..", "tests", "vectors", "account-record-delete-ops.json")
	if os.Getenv("WRITE_ACCOUNT_RECORDS_VECTORS") == "1" {
		if err := os.WriteFile(path, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil || string(want) != string(out)+"\n" {
		t.Fatal("the delete's statements changed: WRITE_ACCOUNT_RECORDS_VECTORS=1 go test -count=1 -run TestDelete_vectors .")
	}
}
