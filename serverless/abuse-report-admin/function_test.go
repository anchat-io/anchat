//go:build !wasip1

// abuse-report-admin: the operator's view of the reports —
// rows and file ids, never plaintext; a close once; reviewers by username tag.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const reportID = "2c1d6a4e-8b3f-4a7c-9d2e-1f0a3b4c5d6e"

func admin(reads ...string) {
	oh.ResetHost()
	oh.Host.ClockMs = 1764000000000
	oh.SetTestPepper()
	oh.Host.QueryResults = reads
}

const row = `{"rows":[{"report_id":"` + reportID + `","target_kind":"user","target_conversation_id":null,"sealed_file_id":"0123456789abcdef0123456789abcdef","sealed_bytes":2097152,"created_at":1,"status":"open","closed_at":null,"action_note":null}]}`

func TestList_openFirstNoPlaintext(t *testing.T) {
	admin(row)
	out := oh.RunMain(t, main, `{"action":"list"}`)
	if !strings.Contains(out, `"sealed_file_id"`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("listed, nothing written; got %s", out)
	}
	if !strings.Contains(oh.Host.Queries[0].Query, "CASE status WHEN 'open' THEN 0") {
		t.Fatal("open reports first")
	}
}

var nonce = strings.Repeat("cd", 32)

func TestClose_onceAsAnOperatorWrite(t *testing.T) {
	admin(oh.NoRecord, oh.NothingOwed)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, `{"action":"close","report_id":"`+reportID+`","outcome":"dismissed","note":"no evidence"}`)
	if !strings.Contains(out, `"status":"dismissed"`) || !strings.Contains(out, `"notified":false`) {
		t.Fatalf("closed; got %s", out)
	}
	ops := oh.CommitWith(t, "UPDATE abuse_reports SET status", "INSERT INTO idempotency_log")
	if got := oh.ArgsOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(got, oh.OperatorRecordKey("report.close", reportID)) {
		t.Fatalf("one record per report: %s", got)
	}
	// MUTATION: a closed report closed again, with another outcome.
	if rec := oh.SQLOf(ops, "INSERT INTO idempotency_log"); !strings.Contains(rec, "status = 'open'") {
		t.Fatalf("guarded on an open report: %s", rec)
	}
	if strings.Contains(strings.Join(oh.Host.TxOps, "\n"), "system_notices") {
		t.Fatal("no reply unless asked")
	}
	if hourOf(1764000123456) != 1764000000000 {
		t.Fatal("the close is kept to its hour")
	}
	admin()
	if out := oh.RunMain(t, main, `{"action":"close","report_id":"`+reportID+`","outcome":"kept","note":"n"}`); !strings.Contains(out, "VALIDATION_FAILED") {
		t.Fatalf("an outcome not named; got %s", out)
	}
}

func TestClose_theReplyGoesToTheReporterTheSealProves(t *testing.T) {
	for outcome, fixed := range map[string]string{"actioned": replyActioned, "dismissed": replyDismissed} {
		admin(oh.NoRecord, oh.NothingOwed)
		oh.Host.TxResults = []string{oh.TxAuto}
		out := oh.RunMain(t, main, `{"action":"close","report_id":"`+reportID+`","outcome":"`+outcome+
			`","note":"suspended them 7 days","notify":true,"reply_note":"Thanks for the screenshots.",`+
			`"reporter_user_id":"carol","reporter_nonce":"`+nonce+`"}`)
		if !strings.Contains(out, `"notified":true`) {
			t.Fatalf("closed and told; got %s", out)
		}
		ops := oh.CommitWith(t, "INSERT INTO system_notices", "INSERT INTO system_notice_recipients", "UPDATE abuse_reports SET status")
		notice := oh.ArgsOf(ops, "INSERT INTO system_notices")
		if !strings.Contains(notice, fixed) || !strings.Contains(notice, "Thanks for the screenshots.") {
			t.Fatalf("%s: the fixed text and the note: %s", outcome, notice)
		}
		// MUTATION: the operator's note in the reply — the reporter learns what was done to whom.
		if strings.Contains(notice, "suspended them") || strings.Contains(notice, reportID) {
			t.Fatal("the operator's own note, and the report, are never in the reply")
		}
		// MUTATION: the reply sent to whoever the operator names — AnChat writing to anyone.
		rec := oh.SQLOf(ops, "INSERT INTO idempotency_log")
		args := oh.ArgsOf(ops, "INSERT INTO idempotency_log")
		if !strings.Contains(rec, "reporter_commit = ?") || !strings.Contains(rec, "is_active = 1") ||
			!strings.Contains(args, oh.ReporterCommit(nonce, "carol")) {
			t.Fatalf("proven against the commitment, a live finished account: %s %s", rec, args)
		}
		if strings.Contains(oh.ArgsOf(ops, "UPDATE abuse_reports SET status"), "carol") {
			t.Fatal("the row keeps that it replied, never to whom")
		}
	}
	admin()
	if out := oh.RunMain(t, main, `{"action":"close","report_id":"`+reportID+`","outcome":"actioned","note":"n","notify":true}`); !strings.Contains(out, "VALIDATION_FAILED") {
		t.Fatalf("a reply names the reporter the seal holds; got %s", out)
	}
	admin()
	long := strings.Repeat("x", replyNoteMax+1)
	if out := oh.RunMain(t, main, `{"action":"close","report_id":"`+reportID+`","outcome":"actioned","note":"n","notify":true,"reply_note":"`+long+
		`","reporter_user_id":"carol","reporter_nonce":"`+nonce+`"}`); !strings.Contains(out, "VALIDATION_FAILED") {
		t.Fatalf("a note past 300 characters is refused; got %s", out)
	}
	if id, ok := replyNoticeID(); !ok || !oh.IsUUIDv4(id) {
		t.Fatalf("the reply's id is a fresh UUIDv4: %s", id)
	}
	if n := len([]rune(replyBody("dismissed", long[:replyNoteMax]))); n > oh.SystemNoticeBodyMax {
		t.Fatalf("the longest reply fits a notice: %d", n)
	}
}

func TestReviewer_byTagNeverByName(t *testing.T) {
	admin(`{"rows":[{"user_id":"rev-1"}]}`)
	oh.Host.TxResults = []string{oh.TxAuto}
	out := oh.RunMain(t, main, `{"action":"reviewer-add","username":"Moderator_1"}`)
	if !strings.Contains(out, `"user_id":"rev-1"`) {
		t.Fatalf("added; got %s", out)
	}
	if q := oh.Host.Queries[0]; !strings.Contains(q.Query, "username_tag = ?") || strings.Contains(strings.ToLower(q.Args), "moderator") {
		t.Fatalf("by tag: %+v", q)
	}
	if !strings.Contains(oh.Host.TxOps[0], "INSERT INTO report_reviewers") {
		t.Fatal("the reviewer row")
	}
	admin(`{"rows":[]}`)
	if out := oh.RunMain(t, main, `{"action":"reviewer-remove","username":"nobody"}`); !strings.Contains(out, "no_such_account") {
		t.Fatalf("refused by name; got %s", out)
	}
}
