//go:build !wasip1

// account-record.put: compare-and-set on the version, one
// commit with the records topic's event; each refusal by name. The commits are
// EXECUTED by tests/specs/account-records-sql.test.ts (vectors_test.go).
package main

import (
	"encoding/base64"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var rid = strings.Repeat("a", 32)

func put(version int, blob string) string {
	return `{"record_id":"` + rid + `","expected_version":` + string(rune('0'+version)) + `,"blob":"` + blob + `"}`
}

var small = base64.StdEncoding.EncodeToString([]byte("sealed record"))

// asDevice scripts a finished caller on a standing device, its write never
// made, and its budget within the hour.
func asDevice() {
	oh.CallerOfDevice()
	oh.Host.ClockMs = 1790000000000
	oh.Host.QueryResults = append(oh.Host.QueryResults, oh.NoRecord)
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`, oh.TxAuto}
}

func TestPut_aCreateIsOneCommitWithItsEventCarryingTheBlob(t *testing.T) {
	asDevice()
	out := oh.RunMain(t, main, put(0, small))
	if !strings.Contains(out, `"version":1`) {
		t.Fatalf("created at version 1: %s", out)
	}
	ops := oh.CommitWith(t, "INSERT INTO account_records", "INSERT INTO events", "INSERT INTO idempotency_log")
	ev := oh.SQLOf(ops, "INSERT INTO events")
	args := oh.ArgsOf(ops, "INSERT INTO events")
	// MUTATION: the event without the blob — every other device lists the
	// record on every change.
	if !strings.Contains(args, "user/user-1/records") || !strings.Contains(args, `"blob":"`+small+`"`) ||
		!strings.Contains(args, `"version":1`) || ev == "" {
		t.Fatalf("record.changed on the account's records topic, with the blob: %s", args)
	}
	// MUTATION: the guard's row count dropped — an account fills the table.
	if !strings.Contains(strings.Join(oh.Host.TxOps, " "), "COUNT(*) FROM account_records") {
		t.Fatal("a create holds the account's row limit")
	}
}

func TestPut_aBlobOverTheEventsBoundIsNamedNotCarried(t *testing.T) {
	asDevice()
	big := base64.StdEncoding.EncodeToString(make([]byte, oh.AccountRecordEventBlobMax))
	oh.RunMain(t, main, put(3, big))
	args := oh.ArgsOf(oh.CommitWith(t, "INSERT INTO events"), "INSERT INTO events")
	if strings.Contains(args, "blob") || !strings.Contains(args, `"version":4`) {
		t.Fatalf("the record named, the device lists it: %s", args)
	}
	if !strings.Contains(strings.Join(oh.Host.TxOps, " "), "SET version = version + 1") {
		t.Fatal("a replace moves the version by one, at the expected one")
	}
}

func TestPut_refusals(t *testing.T) {
	for b, reason := range map[string]string{
		`{"record_id":"x","expected_version":0,"blob":"` + small + `"}`: "record_id",
		`{"record_id":"` + rid + `","blob":"` + small + `"}`:            "expected_version",
		`{"record_id":"` + rid + `","expected_version":0,"blob":"!!"}`:  "blob",
		`{"record_id":"` + rid + `","expected_version":0,"blob":""}`:    "blob",
		put(0, strings.Repeat("A", oh.AccountRecordBlobMax+4)):          "blob_size",
	} {
		oh.ResetHost()
		if out := oh.RunMain(t, main, b); !strings.Contains(out, `"reason":"`+reason+`"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: %s", reason, out)
		}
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

// Two puts at one version with different sealed blobs (two devices,
// or one record sealed afresh after a lost answer) are two requests — the
// second reaches the version guard and is answered RECORD_VERSION_CONFLICT,
// which the device merges; the same blob sent again is the first request.
func TestPut_theRequestKeyNamesTheBlob(t *testing.T) {
	other := base64.StdEncoding.EncodeToString([]byte("sealed again, another nonce"))
	asDevice()
	oh.RunMain(t, main, put(1, small))
	first := recordKeyRead(t)
	oh.ResetHost()
	asDevice()
	oh.RunMain(t, main, put(1, other))
	second := recordKeyRead(t)
	// MUTATION: the key back to the record and the version alone — the second
	// blob meets the first's record, CONFLICT request_key_reused, final, and
	// the device's value is lost to the next fetch.
	if first == second {
		t.Fatalf("one key for two blobs at one version: %s", first)
	}
	want := oh.RecordKey("account-record.put", "user-1", oh.RequestKey(rid, "1", blobDigest(other)))
	if !strings.Contains(second, want) {
		t.Fatalf("the key is the record, the version and the blob's digest: %s, want %s", second, want)
	}

	// The same blob sent again (its answer lost) is answered from its record.
	oh.ResetHost()
	oh.CallerOfDevice()
	v := int64(1)
	oh.Host.QueryResults = append(oh.Host.QueryResults, oh.RecordedRow(t,
		request{RecordID: rid, ExpectedVersion: &v, Blob: small}, true, 7, `{"result":{"version":2}}`),
		oh.NothingOwed)
	out := oh.RunMain(t, main, put(1, small))
	if !strings.Contains(out, `"version":2`) || strings.Contains(out, "request_key_reused") ||
		strings.Contains(strings.Join(oh.Host.TxOps, " "), "account_records") {
		t.Fatalf("a put sent again is answered as the first was, nothing committed: %s", out)
	}
}
