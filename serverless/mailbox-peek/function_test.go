//go:build !wasip1

// A page of a mailbox for its device's notification extension, believed by
// the mailbox's peek key alone.
package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const nowMin = 29400000

var (
	mbox    = strings.Repeat("b", 32)
	peekKey = ed25519.NewKeyFromSeed([]byte(strings.Repeat("s", 32)))
	peekPub = base64.StdEncoding.EncodeToString(peekKey.Public().(ed25519.PublicKey))

	keyRowOf  = `{"rows":[{"peek_pub":"` + peekPub + `"}]}`
	noKeyRow  = `{"rows":[{"peek_pub":null}]}`
	noMailbox = `{"rows":[]}`
	spent     = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":1}]}`
	overSpent = `{"committed":true,"results":[{"rows_affected":0},{"rows_affected":0}]}`
)

// signedBy is a request for `mailbox` signed by `key`.
func signedBy(key ed25519.PrivateKey, mailbox string, afterSeq, atMin int64) string {
	sig := ed25519.Sign(key, oh.CanonicalMailboxPeek(mailbox, afterSeq, atMin))
	return fmt.Sprintf(`{"mailbox_id":"%s","after_seq":%d,"at_min":%d,"sig":"%s"}`,
		mailbox, afterSeq, atMin, base64.StdEncoding.EncodeToString(sig))
}

func signed(afterSeq, atMin int64) string { return signedBy(peekKey, mbox, afterSeq, atMin) }

// host scripts the clock and the key row the function reads. No caller: the
// function is public and is sent with no session.
func host(keyRow string) {
	oh.ResetHost()
	oh.Host.ClockMs = nowMin*60000 + 12345
	oh.Host.QueryResults = []string{keyRow}
}

// page scripts the budget's commit and then the page's two reads, as mailbox-pull reads them.
func page(seqRow, rows string) {
	oh.Host.TxResults = []string{spent}
	oh.Host.BatchResults = []string{`{"results":[{"rows":[` + seqRow + `]},{"rows":` + rows + `}]}`}
}

func rowsOf(n, blobLen int) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = fmt.Sprintf(`{"seq":%d,"deposit_id":"%032x","blob":"%s","size_class":1,"deposited_min":29400000,"door_kind":"intro"}`, i+5, i+5, strings.Repeat("A", blobLen))
	}
	return "[" + strings.Join(parts, ",") + "]"
}

// answer is the page as `mailbox.pull` answers it: one decoder serves both.
type answer struct {
	Result struct {
		MailboxID   string              `json:"mailbox_id"`
		Deposits    []oh.MailboxDeposit `json:"deposits"`
		PrunedBelow int64               `json:"pruned_below"`
		NextSeq     int64               `json:"next_seq"`
		More        bool                `json:"more"`
	} `json:"result"`
}

func TestPeek_aGoodSignatureReadsThePageAndWritesNothingElse(t *testing.T) {
	host(keyRowOf)
	page(`{"next_seq":8,"pruned_below":1}`, rowsOf(3, 16))
	out := oh.RunMain(t, main, signed(4, nowMin))
	var a answer
	if err := json.Unmarshal([]byte(out), &a); err != nil || !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a page: %s", out)
	}
	// MUTATION: a shape of its own — the extension needs a second decoder, and
	// the two drift.
	if a.Result.MailboxID != mbox || len(a.Result.Deposits) != 3 || a.Result.Deposits[0].Seq != 5 ||
		a.Result.Deposits[0].K != 1 || a.Result.Deposits[0].DoorKind != "intro" ||
		a.Result.Deposits[0].DepositID != fmt.Sprintf("%032x", 5) ||
		a.Result.NextSeq != 8 || a.Result.PrunedBelow != 1 || a.Result.More {
		t.Fatalf("the page as pull answers it: %+v", a.Result)
	}
	ops := oh.CommitWith(t, "FROM mailbox_seq", "FROM deposits")
	// MUTATION: another mailbox's rows read, or after_seq ignored.
	if oh.ArgsOf(ops, "FROM deposits") != `[[`+mbox+` 4 65]]` {
		t.Fatalf("this mailbox, after the position, one more than the page: %s", oh.ArgsOf(ops, "FROM deposits"))
	}
	// MUTATION: a peek that acknowledges — the app would never pull what the
	// extension read, and the messages are lost. MUTATION: a
	// push gate written by the peek again — the gate is gone, every urgent
	// deposit pushes.
	for _, tx := range oh.Host.TxOps {
		if strings.Contains(tx, "DELETE FROM deposits") || strings.Contains(tx, "UPDATE deposits") ||
			strings.Contains(tx, "mailbox_seq SET") {
			t.Fatalf("a peek deletes and moves nothing, and arms nothing: %s", tx)
		}
	}
	if got := oh.Host.Queries[0].Args; got != `["`+mbox+`"]` {
		t.Fatalf("the key of the mailbox the request names: %s", got)
	}
}

func TestPeek_theFourRefusalsAreOneAnswer_andSpendNothing(t *testing.T) {
	stranger := ed25519.NewKeyFromSeed([]byte(strings.Repeat("x", 32)))
	cases := []struct{ name, keyRow, body, step string }{
		{"no such mailbox", noMailbox, signed(4, nowMin), "no_mailbox"},
		{"a mailbox with no peek key", noKeyRow, signed(4, nowMin), "no_peek_key"},
		{"another key's signature", keyRowOf, signedBy(stranger, mbox, 4, nowMin), "bad_signature"},
		{"a minute behind the window", keyRowOf, signed(4, nowMin-6), "stale"},
		{"a minute ahead of the window", keyRowOf, signed(4, nowMin+6), "stale"},
	}
	first := ""
	for _, c := range cases {
		host(c.keyRow)
		out := oh.RunMain(t, main, c.body)
		if !strings.Contains(out, `"code":"AUTH_FORBIDDEN"`) || !strings.Contains(out, `"retryable":false`) {
			t.Fatalf("%s: %s", c.name, out)
		}
		if first == "" {
			first = out
		}
		// MUTATION: NOT_FOUND for a mailbox that does not exist, or a message
		// per case — the function says which mailbox ids exist.
		if out != first {
			t.Fatalf("%s answers apart from the others:\n%s\n%s", c.name, out, first)
		}
		// MUTATION: the budget charged before the signature is judged — anyone
		// who knows a mailbox id spends its device's peeks.
		if len(oh.Host.TxOps) != 0 || len(oh.Host.Executes) != 0 {
			t.Fatalf("%s: nothing spent, nothing read: %v", c.name, oh.Host.TxOps)
		}
		logged := strings.Join(oh.Host.Logs, "\n")
		if !strings.Contains(logged, "step:refused "+c.step) {
			t.Fatalf("%s: the case is in the log by step: %q", c.name, logged)
		}
		// MUTATION: the mailbox in the log line — a timeline of who is written to.
		if strings.Contains(logged, mbox) {
			t.Fatalf("%s: no mailbox in the log: %q", c.name, logged)
		}
	}
}

func TestPeek_aSignatureServesOnlyTheRequestItSigned(t *testing.T) {
	var req map[string]interface{}
	if err := json.Unmarshal([]byte(signed(4, nowMin)), &req); err != nil {
		t.Fatal(err)
	}
	for field, value := range map[string]interface{}{
		// MUTATION: after_seq or the mailbox left out of the signed bytes.
		"after_seq": 0, "mailbox_id": strings.Repeat("c", 32), "at_min": nowMin + 1,
	} {
		moved := map[string]interface{}{}
		for k, v := range req {
			moved[k] = v
		}
		moved[field] = value
		body, _ := json.Marshal(moved)
		host(keyRowOf)
		out := oh.RunMain(t, main, string(body))
		if !strings.Contains(out, `"code":"AUTH_FORBIDDEN"`) || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s changed under the signature: %s", field, out)
		}
	}
}

func TestPeek_theEdgesOfTheWindowAreBelieved(t *testing.T) {
	for _, at := range []int64{nowMin - 5, nowMin + 5} {
		host(keyRowOf)
		page(`{"next_seq":1,"pruned_below":1}`, `[]`)
		if out := oh.RunMain(t, main, signed(0, at)); !strings.Contains(out, `"ok":true`) {
			t.Fatalf("at %d: %s", at, out)
		}
	}
}

func TestPeek_theBudgetIsTheMailboxs_chargedOnceBeforeThePage(t *testing.T) {
	host(keyRowOf)
	page(`{"next_seq":8,"pruned_below":1}`, `[]`)
	oh.RunMain(t, main, signed(4, nowMin))
	if len(oh.Host.TxOps) != 2 {
		t.Fatalf("the spend, then the page: %v", oh.Host.TxOps)
	}
	// MUTATION: the budget keyed on something a caller chooses (or not charged
	// at all) — one key reads without bound.
	if !strings.Contains(oh.Host.TxOps[0], "INSERT INTO user_lookups") ||
		!strings.Contains(oh.Host.TxOps[0], `"`+oh.MailboxPeekBudgetKey(mbox)+`"`) ||
		!strings.Contains(oh.Host.TxOps[0], fmt.Sprintf(",1,%d,", oh.MailboxPeeksPerHour)) ||
		!strings.Contains(oh.Host.TxOps[0], fmt.Sprintf(",1,%d]", oh.MailboxPeeksPerDay)) {
		t.Fatalf("one unit of this mailbox's peek budget: %s", oh.Host.TxOps[0])
	}

	// Over budget: refused by name, retryable, and nothing read.
	host(keyRowOf)
	oh.Host.TxResults = []string{overSpent}
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	out := oh.RunMain(t, main, signed(4, nowMin))
	// MUTATION: the page served over budget.
	if !strings.Contains(out, `"code":"RATE_LIMITED"`) || !strings.Contains(out, `"reason":"mailbox_peek_budget"`) ||
		!strings.Contains(out, `"retry_after"`) || len(oh.Host.TxOps) != 1 {
		t.Fatalf("over budget: %s %v", out, oh.Host.TxOps)
	}
}

func TestPeek_aLossIsStated_andThePageIsBoundedAsPullsIs(t *testing.T) {
	host(keyRowOf)
	page(`{"next_seq":30,"pruned_below":21}`, `[]`)
	out := oh.RunMain(t, main, signed(3, nowMin))
	var a answer
	// MUTATION: pruned_below dropped — the empty page reads as nothing came.
	if json.Unmarshal([]byte(out), &a) != nil || a.Result.PrunedBelow != 21 || len(a.Result.Deposits) != 0 {
		t.Fatalf("pruned below 21, stated: %s", out)
	}
	// Two deposits of 600 KiB: the page holds one, and says more wait.
	host(keyRowOf)
	page(`{"next_seq":9,"pruned_below":1}`, rowsOf(2, 600<<10))
	out = oh.RunMain(t, main, signed(0, nowMin))
	// MUTATION: bounds of its own — a page the extension cannot hold in its
	// memory limit.
	if json.Unmarshal([]byte(out), &a) != nil || len(a.Result.Deposits) != 1 || !a.Result.More {
		t.Fatalf("one MiB of text at most: %d %v", len(a.Result.Deposits), a.Result.More)
	}
}

func TestPeek_malformedRequestsAreRefusedBeforeAnyRead(t *testing.T) {
	sig := base64.StdEncoding.EncodeToString(make([]byte, 64))
	for body, reason := range map[string]string{
		`{"mailbox_id":"nope","after_seq":0,"at_min":1,"sig":"` + sig + `"}`:                                "mailbox_id",
		`{"mailbox_id":"` + strings.ToUpper(mbox) + `","after_seq":0,"at_min":1,"sig":"` + sig + `"}`:       "mailbox_id",
		`{"mailbox_id":"` + mbox + `","at_min":1,"sig":"` + sig + `"}`:                                      "after_seq",
		`{"mailbox_id":"` + mbox + `","after_seq":-1,"at_min":1,"sig":"` + sig + `"}`:                       "after_seq",
		`{"mailbox_id":"` + mbox + `","after_seq":0,"sig":"` + sig + `"}`:                                   "at_min",
		`{"mailbox_id":"` + mbox + `","after_seq":0,"at_min":1}`:                                            "sig",
		`{"mailbox_id":"` + mbox + `","after_seq":0,"at_min":1,"sig":"` + sig[:40] + `"}`:                   "sig",
		`{"mailbox_id":"` + mbox + `","after_seq":0,"at_min":1,"sig":"` + sig[:10] + `\n` + sig[10:] + `"}`: "sig",
	} {
		host(keyRowOf)
		out := oh.RunMain(t, main, body)
		if !strings.Contains(out, `"code":"VALIDATION_FAILED"`) || !strings.Contains(out, `"reason":"`+reason+`"`) {
			t.Fatalf("%s: %s", body, out)
		}
		if len(oh.Host.Queries) != 0 || len(oh.Host.TxOps) != 0 {
			t.Fatalf("%s: nothing read: %v", body, oh.Host.Queries)
		}
	}
}

func TestPeek_aBrokenKeyRowIsNeverReadAsNoKey(t *testing.T) {
	host(`{"rows":[{"peek_pub":"not a key"}]}`)
	out := oh.RunMain(t, main, signed(4, nowMin))
	if !strings.Contains(out, `"code":"SERVER_ERROR"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("a broken row: %s", out)
	}
}

func TestPeek_vector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-peek-ops.json", []oh.OpsVectorEntry{
		{Name: "peek key", Kind: "query", SQL: oh.MailboxPeekKeySQL},
		{Name: "position", Kind: "query", SQL: oh.MailboxSeqReadSQL},
		{Name: "page", Kind: "query", SQL: oh.MailboxPageReadSQL},
	})
}
