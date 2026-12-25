//go:build !wasip1

// A page of the device's own mailbox, bounded, with a loss named.
package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

var mbox = strings.Repeat("b", 32)

func ownMailbox() {
	oh.CallerOfSessionDevice()
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[{"mailbox_id":"`+mbox+`"}]}`)
}

func rowsOf(n, blobLen int) string {
	parts := make([]string, n)
	for i := range parts {
		parts[i] = fmt.Sprintf(`{"seq":%d,"deposit_id":"%032x","blob":"%s","size_class":1,"deposited_min":29400000,"door_kind":"intro"}`, i+5, i+5, strings.Repeat("A", blobLen))
	}
	return "[" + strings.Join(parts, ",") + "]"
}

type answer struct {
	Result struct {
		MailboxID   string `json:"mailbox_id"`
		Deposits    []oh.MailboxDeposit
		PrunedBelow int64 `json:"pruned_below"`
		NextSeq     int64 `json:"next_seq"`
		More        bool  `json:"more"`
	} `json:"result"`
}

func pull(t *testing.T, body string, seqRow string, rows string) answer {
	t.Helper()
	ownMailbox()
	oh.Host.BatchResults = append(oh.Host.BatchResults, `{"results":[{"rows":[`+seqRow+`]},{"rows":`+rows+`}]}`)
	out := oh.RunMain(t, main, body)
	var a answer
	if err := json.Unmarshal([]byte(out), &a); err != nil || !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a page: %s", out)
	}
	return a
}

// rawPull is pull's answer as written, refusal or page.
func rawPull(t *testing.T, body string, seqRow string, rows string) string {
	t.Helper()
	ownMailbox()
	oh.Host.BatchResults = append(oh.Host.BatchResults, `{"results":[{"rows":[`+seqRow+`]},{"rows":`+rows+`}]}`)
	return oh.RunMain(t, main, body)
}

func TestPull_aPageOfTheOwnMailboxWithItsPosition(t *testing.T) {
	a := pull(t, `{"after_seq":4}`, `{"next_seq":8,"pruned_below":1}`, rowsOf(3, 16))
	if a.Result.MailboxID != mbox || len(a.Result.Deposits) != 3 || a.Result.Deposits[0].Seq != 5 ||
		a.Result.Deposits[0].K != 1 || a.Result.NextSeq != 8 || a.Result.More {
		t.Fatalf("the page: %+v", a.Result)
	}
	batch := oh.Host.TxOps[len(oh.Host.TxOps)-1]
	// MUTATION: another mailbox's rows read, or after_seq ignored.
	if !strings.Contains(batch, `"args":["`+mbox+`",4,65]`) {
		t.Fatalf("this mailbox, after the position, one more than the page: %s", batch)
	}
}

func TestPull_boundedByCountAndBytes_yetAlwaysOneDeposit(t *testing.T) {
	a := pull(t, `{"after_seq":0,"limit":2}`, `{"next_seq":9,"pruned_below":1}`, rowsOf(3, 8))
	if len(a.Result.Deposits) != 2 || !a.Result.More {
		t.Fatalf("two and more: %+v", a.Result)
	}
	// Two deposits of 600 KiB: the page holds one, and says more wait.
	a = pull(t, `{"after_seq":0}`, `{"next_seq":9,"pruned_below":1}`, rowsOf(2, 600<<10))
	if len(a.Result.Deposits) != 1 || !a.Result.More {
		t.Fatalf("one MiB of text at most: %d %v", len(a.Result.Deposits), a.Result.More)
	}
	// MUTATION: the byte cap applied to the first — a deposit larger than the
	// cap would never be pulled.
	a = pull(t, `{"after_seq":0}`, `{"next_seq":9,"pruned_below":1}`, rowsOf(1, 2<<20))
	if len(a.Result.Deposits) != 1 {
		t.Fatal("one deposit whatever its size")
	}
}

func TestPull_aLossIsStated(t *testing.T) {
	a := pull(t, `{"after_seq":3}`, `{"next_seq":30,"pruned_below":21}`, `[]`)
	// MUTATION: pruned_below dropped — the empty page reads as nothing came.
	if a.Result.PrunedBelow != 21 || len(a.Result.Deposits) != 0 {
		t.Fatalf("pruned below 21, stated: %+v", a.Result)
	}
}

func TestPull_refusals(t *testing.T) {
	for body, reason := range map[string]string{
		`{}`: "after_seq", `{"after_seq":-1}`: "after_seq",
		`{"after_seq":0,"limit":0}`: "limit", `{"after_seq":0,"limit":65}`: "limit",
	} {
		ownMailbox()
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"reason":"`+reason+`"`) {
			t.Fatalf("%s: %s", body, out)
		}
	}
	oh.CallerOfSessionDevice()
	oh.Host.QueryResults = append(oh.Host.QueryResults, `{"rows":[]}`)
	if out := oh.RunMain(t, main, `{"after_seq":0}`); !strings.Contains(out, `"code":"MAILBOX_NOT_REGISTERED"`) {
		t.Fatalf("no mailbox yet: %s", out)
	}
}

func TestPull_vector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-pull-ops.json", []oh.OpsVectorEntry{
		{Name: "own mailbox", Kind: "query", SQL: oh.OwnMailboxSQL},
		{Name: "position", Kind: "query", SQL: oh.MailboxSeqReadSQL},
		{Name: "page", Kind: "query", SQL: oh.MailboxPageReadSQL},
	})
}

// Each deposit carries the kind of the door it came through; a row
// without one is a broken row, never a page that leaves it out.
func TestPull_eachDepositNamesItsDoorKind(t *testing.T) {
	a := pull(t, `{"after_seq":4}`, `{"next_seq":8,"pruned_below":1}`, rowsOf(1, 16))
	// MUTATION: the kind dropped from the page — the device refuses it.
	if len(a.Result.Deposits) != 1 || a.Result.Deposits[0].DoorKind != "intro" {
		t.Fatalf("door_kind on each deposit: %+v", a)
	}
	bad := strings.Replace(rowsOf(1, 16), `"intro"`, `""`, 1)
	if out := rawPull(t, `{"after_seq":4}`, `{"next_seq":8,"pruned_below":1}`, bad); !strings.Contains(out, "SERVER_ERROR") {
		t.Fatalf("a deposit with no kind: %s", out)
	}
}

// Each deposit carries its deposit_id, the sender's random key for it: the device finds a deposit
// it already knows of (a declined ring, named by its ring seal) by it. A row whose id is not 32
// lowercase hex is a broken row, never a page that leaves it out.
func TestPull_eachDepositNamesItsDepositID(t *testing.T) {
	a := pull(t, `{"after_seq":4}`, `{"next_seq":8,"pruned_below":1}`, rowsOf(2, 16))
	// MUTATION: the id dropped from the page — a declined ring is matched by its time again.
	if len(a.Result.Deposits) != 2 || a.Result.Deposits[0].DepositID != fmt.Sprintf("%032x", 5) ||
		a.Result.Deposits[1].DepositID != fmt.Sprintf("%032x", 6) {
		t.Fatalf("deposit_id on each deposit: %+v", a)
	}
	for _, bad := range []string{`""`, `"` + strings.Repeat("A", 32) + `"`, `"` + strings.Repeat("a", 31) + `"`} {
		rows := strings.Replace(rowsOf(1, 16), fmt.Sprintf(`"%032x"`, 5), bad, 1)
		// MUTATION: the check left out — a page carries an id the device cannot compare.
		if out := rawPull(t, `{"after_seq":4}`, `{"next_seq":8,"pruned_below":1}`, rows); !strings.Contains(out, "SERVER_ERROR") {
			t.Fatalf("a deposit with id %s: %s", bad, out)
		}
	}
}

// HELD DEPOSITS READ AGAIN (selective ack): the other form, `{seqs}`.

type heldAnswer struct {
	Result struct {
		MailboxID   string              `json:"mailbox_id"`
		Deposits    []oh.MailboxDeposit `json:"deposits"`
		Missing     []int64             `json:"missing"`
		PrunedBelow int64               `json:"pruned_below"`
		NextSeq     int64               `json:"next_seq"`
		More        bool                `json:"more"`
	} `json:"result"`
}

func heldRows(seqs []int64, blobLen int) string {
	parts := make([]string, len(seqs))
	for i, s := range seqs {
		parts[i] = fmt.Sprintf(`{"seq":%d,"deposit_id":"%032x","blob":"%s","size_class":1,"deposited_min":29400000,"door_kind":"contact"}`, s, s, strings.Repeat("A", blobLen))
	}
	return "[" + strings.Join(parts, ",") + "]"
}

func TestPull_heldSeqsReadAgain_withTheMissingNamed(t *testing.T) {
	out := rawPull(t, `{"seqs":[3,7,9]}`, `{"next_seq":20,"pruned_below":5}`, heldRows([]int64{7, 9}, 16))
	var a heldAnswer
	if err := json.Unmarshal([]byte(out), &a); err != nil || !strings.Contains(out, `"ok":true`) {
		t.Fatalf("a page: %s", out)
	}
	// MUTATION: `missing` dropped — the device cannot tell a pruned held deposit
	//   from one the page left for the next read, and waits on it for ever.
	// MUTATION: the held read's id dropped — a kept ring read again is matched by nothing.
	if len(a.Result.Deposits) != 2 || a.Result.Deposits[0].Seq != 7 || fmt.Sprint(a.Result.Missing) != "[3]" ||
		a.Result.Deposits[0].DepositID != fmt.Sprintf("%032x", 7) ||
		a.Result.PrunedBelow != 5 || a.Result.More {
		t.Fatalf("7 and 9, 3 missing below the prune line: %+v", a.Result)
	}
	batch := oh.Host.TxOps[len(oh.Host.TxOps)-1]
	// MUTATION: another mailbox's rows read, or the seqs not bound as one array.
	if !strings.Contains(batch, `"args":["`+mbox+`","[3,7,9]"]`) || !strings.Contains(batch, "json_each") {
		t.Fatalf("this mailbox, the asked seqs: %s", batch)
	}
}

func TestPull_heldReadKeepsThePageBound(t *testing.T) {
	out := rawPull(t, `{"seqs":[3,4]}`, `{"next_seq":20,"pruned_below":1}`, heldRows([]int64{3, 4}, 600<<10))
	var a heldAnswer
	_ = json.Unmarshal([]byte(out), &a)
	// The second is left for the next read: neither returned nor missing.
	if len(a.Result.Deposits) != 1 || !a.Result.More || len(a.Result.Missing) != 0 {
		t.Fatalf("one MiB at most, the rest said: %+v", a.Result)
	}
}

func TestPull_heldReadRefusals(t *testing.T) {
	long := make([]string, oh.MailboxHeldReadMax+1)
	for i := range long {
		long[i] = fmt.Sprint(i + 1)
	}
	for body, reason := range map[string]string{
		`{"seqs":[]}`:                                "seqs",
		`{"seqs":[0]}`:                               "seqs",
		`{"seqs":[4,3]}`:                             "seqs",
		`{"seqs":[4,4]}`:                             "seqs",
		`{"seqs":[4],"after_seq":0}`:                 "seqs",
		`{"seqs":[4],"limit":2}`:                     "seqs",
		`{"seqs":[` + strings.Join(long, ",") + `]}`: "seqs",
	} {
		ownMailbox()
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"reason":"`+reason+`"`) {
			t.Fatalf("%s: %s", body, out)
		}
	}
	// A seq the mailbox has not reached: the device's positions are wrong.
	out := rawPull(t, `{"seqs":[4,20]}`, `{"next_seq":20,"pruned_below":1}`, `[]`)
	if !strings.Contains(out, `"reason":"seqs_ahead"`) {
		t.Fatalf("ahead: %s", out)
	}
}

func TestPull_heldVector(t *testing.T) {
	oh.CheckOpsVector(t, "mailbox-pull-held-ops.json", []oh.OpsVectorEntry{
		{Name: "own mailbox", Kind: "query", SQL: oh.OwnMailboxSQL},
		{Name: "position", Kind: "query", SQL: oh.MailboxSeqReadSQL},
		{Name: "held", Kind: "query", SQL: oh.MailboxHeldReadSQL},
	})
}
