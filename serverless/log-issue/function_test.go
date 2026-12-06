//go:build !wasip1

// The device's group-log tokens, blind, in fixed daily amounts, for today's or
// tomorrow's key day, once per request.
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

// 2026-11-15 12:00 UTC: UTC day 20772.
var clock = time.Date(2026, 11, 15, 12, 0, 0, 0, time.UTC).UnixMilli()

const today = int64(20772)

// What the stub was asked: the label and key day of each evaluation.
var asked []string

// realIssue is the function's own issuance, kept before the tests stub it.
var realIssue = issueBatch

// stubIssue stands in for introvoprf.IssueGlogBatch: each element evaluates to
// a recognisable value, an element of all zero bytes is refused as introvoprf
// refuses a non-canonical one; the key day is judged as the real one judges it.
func stubIssue(seed []byte, l introvoprf.GlogLabel, keyDay, nowMs int64, blinded [][]byte) ([][]byte, []byte, string, error) {
	if err := introvoprf.JudgeGlogIssueDay(keyDay, nowMs); err != nil {
		return nil, nil, "", err
	}
	asked = append(asked, fmt.Sprintf("%s:%d", l.Name(), keyDay))
	out := make([][]byte, len(blinded))
	for i, e := range blinded {
		if e[0] == 0 {
			return nil, nil, "", introvoprf.ErrInvalidElement
		}
		out[i] = append([]byte{0xee}, e[1:]...)
	}
	return out, make([]byte, 64), "00112233445566ff", nil
}

func blindedList(n int, first byte) []string {
	out := make([]string, n)
	for i := range out {
		e := make([]byte, 32)
		e[0], e[1] = first, byte(i)
		out[i] = base64.StdEncoding.EncodeToString(e)
	}
	return out
}

func body(label string, keyDay int64, blinded []string) string {
	b, _ := json.Marshal(map[string]interface{}{"label": label, "key_day": keyDay, "blinded": blinded})
	return string(b)
}

// device scripts a finished caller on its standing device ios-a that was issued
// `already` tokens of the label under the key day asked.
func device(already int) {
	oh.CallerOfDevice()
	oh.Host.ClockMs = clock
	oh.GlogTestSecrets()
	issueBatch = stubIssue
	asked = nil
	oh.Host.QueryResults = append(oh.Host.QueryResults, oh.NoRecord)
	oh.Host.BatchResults = append(oh.Host.BatchResults, oh.BatchOf([]map[string]interface{}{{"tokens": already}}))
	oh.Host.TxResults = []string{oh.TxAuto}
}

func TestIssue_aBatchEvaluatedAndCounted(t *testing.T) {
	device(0)
	out := oh.RunMain(t, main, body("write", today, blindedList(64, 1)))
	var a struct {
		Result struct {
			KeyDay    int64    `json:"key_day"`
			KeyID     string   `json:"key_id"`
			Evaluated []string `json:"evaluated"`
			Proof     string   `json:"proof"`
		} `json:"result"`
	}
	// MUTATION: the answer without the root's key id — the device cannot tell
	// which pinned root to verify against, and refuses it.
	if err := json.Unmarshal([]byte(out), &a); err != nil || a.Result.KeyDay != today || a.Result.KeyID != "00112233445566ff" ||
		len(a.Result.Evaluated) != 64 || a.Result.Proof == "" {
		t.Fatalf("sixty-four evaluated with one proof: %s", out)
	}
	if len(asked) != 1 || asked[0] != fmt.Sprintf("write:%d", today) {
		t.Fatalf("the write root under today's key: %v", asked)
	}
	ops := oh.CommitWith(t, "INSERT INTO group_log_issued", "INSERT INTO idempotency_log")
	// MUTATION: the guard dropped — two batches sent at once both issued.
	if !strings.Contains(oh.SQLOf(ops, "INSERT INTO idempotency_log"), "COALESCE((SELECT SUM(tokens) FROM group_log_issued") {
		t.Fatal("the count judged on is held in the commit")
	}
	if got := oh.ArgsOf(ops, "INSERT INTO group_log_issued"); !strings.HasPrefix(got, fmt.Sprintf("[[user-1 ios-a %d write 64", today)) {
		t.Fatalf("sixty-four for this device, today, write: %s", got)
	}
	// Tomorrow's key day is issued too (a device holds tokens at the day's turn).
	device(0)
	if out := oh.RunMain(t, main, body("read", today+1, blindedList(64, 1))); !strings.Contains(out, `"ok":true`) ||
		len(asked) != 1 || asked[0] != fmt.Sprintf("read:%d", today+1) {
		t.Fatalf("tomorrow's read batch: %s %v", out, asked)
	}
}

func TestIssue_theFixedAmounts(t *testing.T) {
	for _, c := range []struct {
		label        string
		already, ask int
		want         string
	}{
		{"write", 448, 64, `"ok":true`},   // the eighth batch of 512
		{"read", 2047, 1, `"ok":true`},    // the last token of 2,048
		{"write", 500, 12, `"ok":true`},   // a short last batch
		{"write", 0, 63, `"expected":64`}, // a batch is 64 while the day allows
		{"write", 500, 64, `"expected":12`},
		{"read", 0, 64, `"ok":true`},
	} {
		device(c.already)
		// MUTATION: the count unchecked — a device takes more than the day's
		// fixed amount, or a count that tells its activity.
		if out := oh.RunMain(t, main, body(c.label, today, blindedList(c.ask, 1))); !strings.Contains(out, c.want) {
			t.Errorf("%s with %d issued, asking %d: %s", c.label, c.already, c.ask, out)
		}
	}
	device(0)
	out := oh.RunMain(t, main, body("write", today, blindedList(10, 1)))
	if !strings.Contains(out, `"code":"GLOG_COUNT_MISMATCH"`) || !strings.Contains(out, `"reason":"count"`) || !oh.WroteNothing() || len(asked) != 0 {
		t.Fatalf("the count expected, nothing evaluated: %s", out)
	}
	device(512)
	out = oh.RunMain(t, main, body("write", today, blindedList(1, 1)))
	if !strings.Contains(out, `"reason":"issued"`) || !strings.Contains(out, `"expected":0`) || len(asked) != 0 {
		t.Fatalf("the day's 512 issued: %s", out)
	}
}

func TestIssue_keyDayAndShapeRefusals(t *testing.T) {
	for name, c := range map[string]struct {
		body, code, reason string
	}{
		// MUTATION: yesterday's or the day after tomorrow's key issued — a token
		// that redeems on no day, or a budget stockpiled ahead.
		"yesterday":                   {body("write", today-1, blindedList(64, 1)), "GLOG_KEY_DAY", ""},
		"the day after tomorrow":      {body("write", today+2, blindedList(64, 1)), "GLOG_KEY_DAY", ""},
		"a day in milliseconds":       {body("write", clock, blindedList(64, 1)), "VALIDATION_FAILED", "key_day"},
		"no label":                    {body("", today, blindedList(64, 1)), "VALIDATION_FAILED", "label"},
		"another label":               {body("admin", today, blindedList(64, 1)), "VALIDATION_FAILED", "label"},
		"no element":                  {body("write", today, nil), "VALIDATION_FAILED", "blinded"},
		"sixty-five":                  {body("write", today, blindedList(65, 1)), "VALIDATION_FAILED", "blinded"},
		"an element of 31 bytes":      {body("write", today, []string{base64.StdEncoding.EncodeToString(make([]byte, 31))}), "VALIDATION_FAILED", "blinded_element"},
		"a non-canonical element":     {body("write", today, blindedList(64, 0)), "VALIDATION_FAILED", "blinded_element"},
		"an element in two spellings": {body("write", today, []string{strings.TrimRight(blindedList(1, 1)[0], "=")}), "VALIDATION_FAILED", "blinded_element"},
	} {
		device(0)
		out := oh.RunMain(t, main, c.body)
		if !strings.Contains(out, `"code":"`+c.code+`"`) || (c.reason != "" && !strings.Contains(out, `"reason":"`+c.reason+`"`)) || !oh.WroteNothing() {
			t.Errorf("%s: %s", name, out)
		}
	}
	device(0)
	if out := oh.RunMain(t, main, body("write", today+2, blindedList(64, 1))); !strings.Contains(out, fmt.Sprintf(`"current":%d`, today)) {
		t.Fatalf("GLOG_KEY_DAY names the server's day: %s", out)
	}
	device(0)
	delete(oh.Host.Secrets, oh.GlogOprfSeedSecret)
	if out := oh.RunMain(t, main, body("write", today, blindedList(64, 1))); !strings.Contains(out, `"reason":"glog_oprf_seed_missing"`) ||
		!strings.Contains(out, `"retryable":true`) {
		t.Fatalf("no seed: %s", out)
	}
}

func TestIssue_aFinishedAccountsStandingDeviceOnly(t *testing.T) {
	oh.ResetHost()
	if out := oh.RunMain(t, main, body("write", today, blindedList(64, 1))); !strings.Contains(out, `"code":"AUTH_REQUIRED"`) {
		t.Fatalf("no session: %s", out)
	}
	oh.ResetHost()
	oh.Host.CallerJWT = "wallet-1"
	oh.Host.QueryResults = []string{`[{"user_id":"user-1","is_active":0}]`}
	if out := oh.RunMain(t, main, body("write", today, blindedList(64, 1))); !strings.Contains(out, `"code":"ACCOUNT_UNFINISHED"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("an unfinished account: %s", out)
	}
}

func TestIssue_aRequestSentAgainGetsItsFirstAnswer(t *testing.T) {
	device(64)
	first := `{"result":{"key_day":20772,"key_id":"00112233445566ff","evaluated":["x"],"proof":"p"}}`
	req := request{Label: "write", KeyDay: today, Blinded: blindedList(64, 1)}
	oh.Host.QueryResults[1] = oh.RecordedRow(t, req, true, 0, first)
	out := oh.RunMain(t, main, body("write", today, req.Blinded))
	// MUTATION: the record unread — a lost answer is refused GLOG_COUNT_MISMATCH
	// and a batch of the day's fixed amount is gone.
	if !strings.Contains(out, `"evaluated":["x"]`) || !strings.Contains(out, `"deduped":true`) || len(asked) != 0 {
		t.Fatalf("the stored answer: %s", out)
	}
}

// The real issuance (introvoprf.IssueGlogBatch) under the function: the label's
// root under the key day's info, the root's key id in the answer.
func TestIssue_theRealFamily(t *testing.T) {
	device(0)
	issueBatch = realIssue
	// The ristretto255 generator's encoding: a canonical element.
	g, _ := hex.DecodeString("e2f2ae0a6abc4e71a884a961c500515f58e30b6aa582dd8db6a65945e08d2d76")
	blinded := make([]string, 64)
	for i := range blinded {
		blinded[i] = base64.StdEncoding.EncodeToString(g)
	}
	out := oh.RunMain(t, main, body("read", today, blinded))
	seed := bytes.Repeat([]byte{0xab}, 32) // GlogTestSecrets' GLOG_OPRF_SEED
	root, err := introvoprf.DeriveGlogRoot(seed, introvoprf.GlogRead)
	if err != nil {
		t.Fatal(err)
	}
	var a struct {
		Result struct {
			KeyID     string   `json:"key_id"`
			Evaluated []string `json:"evaluated"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(out), &a); err != nil || a.Result.KeyID != root.KeyID || len(a.Result.Evaluated) != 64 {
		t.Fatalf("the read root's batch: %s", out)
	}
	k, _ := introvoprf.DeriveGlogRoot(seed, introvoprf.GlogRead)
	want, _, err := k.BlindEvaluateBatch([][]byte{g}, introvoprf.GlogInfo(introvoprf.GlogRead, today))
	if err != nil || a.Result.Evaluated[0] != base64.StdEncoding.EncodeToString(want[0]) {
		t.Fatal("evaluated under the read root and today's info")
	}
}

func TestIssue_vector(t *testing.T) {
	device(0)
	oh.RunMain(t, main, body("write", today, blindedList(64, 1)))
	ops := oh.CommitWith(t, "INSERT INTO group_log_issued")
	oh.CheckOpsVector(t, "log-issue-ops.json", []oh.OpsVectorEntry{
		{Name: "this device's key day", Kind: "query", SQL: introvoprf.GlogIssuedReadSQL},
		{Name: "guard", Kind: "term", SQL: introvoprf.GlogIssuedGuardSQL},
		{Name: "count issued", Kind: "exec", SQL: oh.SQLOf(ops, "INSERT INTO group_log_issued")},
	})
}
