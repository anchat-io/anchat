//go:build !wasip1

// A private lookup's find: the same bytes whatever the answer,
// one find per evaluated token, the records read before the claim.
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

var clock = time.Date(2026, 11, 8, 23, 0, 0, 0, time.UTC).UnixMilli()

const (
	claimed    = `{"committed":true,"results":[{"kind":"exec","rows_affected":1}]}`
	notClaimed = `{"committed":true,"results":[{"kind":"exec","rows_affected":0}]}`
)

var (
	tagA   = strings.Repeat("a1", 32)
	tagB   = strings.Repeat("b2", 32)
	stored = bytes.Repeat([]byte{0x5c}, oh.IntroRecordBytes)
	nonce  = bytes.Repeat([]byte{7}, 32)
)

func tok() map[string]interface{} {
	return map[string]interface{}{"e": 202611, "t": base64.StdEncoding.EncodeToString(nonce),
		"y": base64.StdEncoding.EncodeToString(make([]byte, 64))}
}

func body(t interface{}, tags ...string) string {
	b, _ := json.Marshal(map[string]interface{}{"lookup_token": t, "tags": tags})
	return string(b)
}

// spend is the token's lookup_spent row as the evaluate left it, `ago`
// minutes back, with `finds` finds.
func spend(ago int64, finds int) []map[string]interface{} {
	return []map[string]interface{}{{"evaluated_min": clock/60000 - ago, "finds": finds}}
}

func record(blob []byte) []map[string]interface{} {
	return []map[string]interface{}{{"blob": base64.StdEncoding.EncodeToString(blob)}}
}

var none = []map[string]interface{}{}

func scripted(reads string, tx ...string) {
	oh.ResetHost()
	oh.Host.ClockMs = clock
	oh.Host.BatchResults = []string{reads}
	oh.Host.TxResults = tx
}

type findAnswer struct {
	Result struct {
		Records []string `json:"records"`
	} `json:"result"`
}

func records(t *testing.T, out string) [][]byte {
	t.Helper()
	var a findAnswer
	if err := json.Unmarshal([]byte(out), &a); err != nil {
		t.Fatalf("decode %s: %v", out, err)
	}
	got := make([][]byte, len(a.Result.Records))
	for i, r := range a.Result.Records {
		raw, err := base64.StdEncoding.DecodeString(r)
		if err != nil {
			t.Fatal(err)
		}
		got[i] = raw
	}
	return got
}

func TestFind_aRecordAndAMissAreTheSameSize(t *testing.T) {
	scripted(oh.BatchOf(spend(3, 0), record(stored), none), claimed)
	out := oh.RunMain(t, main, body(tok(), tagA, tagB))
	got := records(t, out)
	if len(got) != 2 || !bytes.Equal(got[0], stored) {
		t.Fatalf("the stored record first: %s", out)
	}
	// MUTATION: a miss answered as an empty string or null — the size says
	// "nobody has this name" to anyone watching.
	if len(got[1]) != oh.IntroRecordBytes || bytes.Equal(got[1], make([]byte, oh.IntroRecordBytes)) {
		t.Fatalf("a miss is %d random bytes, got %d", oh.IntroRecordBytes, len(got[1]))
	}
	// The claim names the token by its hash, with the window's start.
	ops := oh.CommitWith(t, "UPDATE lookup_spent")
	hash := introvoprf.TokenHash(introvoprf.LookupTokenInput(202611, nonce))
	if args := ops[0].Args; len(args) != 2 || args[0] != hash || args[1] != float64(clock/60000-oh.LookupFindWindowMin) {
		t.Fatalf("the token's hash and the window: %v", args)
	}
	// MUTATION: the claim without `finds = 0` — a second find with one token.
	if sql := oh.SQLOf(ops, "UPDATE lookup_spent"); !strings.Contains(sql, "finds = 0") || !strings.Contains(sql, "evaluated_min > ?") {
		t.Fatalf("one find, inside the window: %s", sql)
	}
	for _, l := range oh.Host.Logs {
		if strings.Contains(l, tagA) || strings.Contains(l, hash) {
			t.Fatalf("a tag or a token in the log: %q", l)
		}
	}
}

func TestFind_eachTagIsReadByBothBranchesOfOneStatement(t *testing.T) {
	scripted(oh.BatchOf(spend(1, 0), none), claimed)
	oh.RunMain(t, main, body(tok(), tagA))
	var batch struct {
		Ops []oh.TxOp `json:"ops"`
	}
	if err := json.Unmarshal([]byte(oh.Host.TxOps[0]), &batch); err != nil || len(batch.Ops) != 2 {
		t.Fatalf("the spend and one record read in one batch: %v", oh.Host.TxOps)
	}
	read := batch.Ops[1]
	// MUTATION: the Invite Only term dropped — a name reaches an Invite Only
	// account; or the liveness terms — a vanished or unfinished account answers.
	for _, term := range []string{"invite_only_enabled = 0", "u.is_active = 1", "u.deleted_at IS NULL", "u.username_tag = ?", "us.invite_code_tag = ?"} {
		if !strings.Contains(read.SQL, term) {
			t.Fatalf("the record read lacks %q: %s", term, read.SQL)
		}
	}
	// MUTATION: the forms swapped — a name opens the code's record and the reverse.
	if len(read.Args) != 4 || read.Args[0] != "username" || read.Args[1] != tagA || read.Args[2] != "code" || read.Args[3] != tagA {
		t.Fatalf("each branch its form and the tag: %v", read.Args)
	}
	// The record read is the leader's (no consistency "none"): a record and a
	// spend written a moment ago must be seen.
	if strings.Contains(oh.Host.TxOps[0], `"consistency":"none"`) {
		t.Fatal("the find reads from the leader")
	}
}

func TestFind_oneFindPerEvaluatedToken(t *testing.T) {
	cases := []struct {
		name, reads, code string
		tx                []string
	}{
		// MUTATION: the spend unread — a find with a token never evaluated reads records for free.
		{"never evaluated", oh.BatchOf(none, record(stored)), "LOOKUP_TOKEN_NOT_EVALUATED", nil},
		// MUTATION: the window unchecked — one old token watches an account for ever.
		{"evaluated eleven minutes ago", oh.BatchOf(spend(11, 0), record(stored)), "LOOKUP_TOKEN_NOT_EVALUATED", nil},
		{"evaluated exactly ten minutes ago", oh.BatchOf(spend(10, 0), record(stored)), "LOOKUP_TOKEN_NOT_EVALUATED", nil},
		{"found once already", oh.BatchOf(spend(2, 1), record(stored)), "LOOKUP_TOKEN_SPENT", nil},
		// Two finds at once: the other one's claim came first.
		{"claimed by another find", oh.BatchOf(spend(2, 0), record(stored)), "LOOKUP_TOKEN_SPENT", []string{notClaimed}},
	}
	for _, c := range cases {
		scripted(c.reads, c.tx...)
		out := oh.RunMain(t, main, body(tok(), tagA))
		if !strings.Contains(out, `"code":"`+c.code+`"`) || strings.Contains(out, "records") {
			t.Fatalf("%s: %s and no record: %s", c.name, c.code, out)
		}
	}
}

func TestFind_shapesAreRefusedByNameAndReadNothing(t *testing.T) {
	cases := []struct {
		name, body, reason string
	}{
		{"no token", body(nil, tagA), "lookup_token"},
		{"no tag", body(tok()), "tags"},
		{"three tags", body(tok(), tagA, tagB, strings.Repeat("c3", 32)), "tags"},
		{"the same tag twice", body(tok(), tagA, tagA), "tags"},
		{"upper-case hex", body(tok(), strings.ToUpper(tagA)), "tags"},
		{"a name for a tag", body(tok(), "alice"), "tags"},
	}
	for _, c := range cases {
		scripted(oh.BatchOf(spend(1, 0), none), claimed)
		out := oh.RunMain(t, main, c.body)
		if !strings.Contains(out, `"reason":"`+c.reason+`"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: VALIDATION_FAILED %s, nothing read: %s", c.name, c.reason, out)
		}
	}
}

func TestFind_aMalformedStoredRecordIsADefectNeverAnAnswer(t *testing.T) {
	scripted(oh.BatchOf(spend(1, 0), record(stored[:100])), claimed)
	out := oh.RunMain(t, main, body(tok(), tagA))
	if !strings.Contains(out, `"code":"SERVER_ERROR"`) || len(oh.Host.TxOps) != 1 {
		t.Fatalf("said, and the token not claimed: %s", out)
	}
}

func TestFind_vector(t *testing.T) {
	oh.CheckOpsVector(t, "directory-find-ops.json", []oh.OpsVectorEntry{
		{Name: "the token's evaluate", Kind: "query", SQL: spentSQL},
		{Name: "the record a tag reaches", Kind: "query", SQL: recordSQL},
		{Name: "claim the find", Kind: "exec", SQL: claimSQL},
	})
}

// A suspended account is a tag with no account, in both
// branches, read by the one predicate (no log line, no query more).
func TestFind_aSuspendedAccountIsHiddenInBothBranches(t *testing.T) {
	if n := strings.Count(recordSQL, oh.AccountNotSuspendedSQL); n != 2 {
		t.Fatalf("both branches hide a suspended account: %d", n)
	}
	if !strings.Contains(oh.AccountNotSuspendedSQL, oh.SuspensionHoldsSQL) {
		t.Fatal("the one predicate")
	}
}
