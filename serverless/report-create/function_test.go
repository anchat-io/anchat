//go:build !wasip1

// report-create: one report about a user or a public group
// — a finished caller, its file measured at the report's one size, charged to
// a budget kept apart under a tag, kept once however often it is sent, and no
// row naming a person; the reviewers woken with a wake that carries nothing.
package main

import (
	"strings"
	"testing"

	oh "anchat/serverless/oramahost"
)

const finished = `[{"user_id":"carol","is_active":1}]`

const reportID = "2c1d6a4e-8b3f-4a7c-9d2e-1f0a3b4c5d6e"

const fileID = "0123456789abcdef0123456789abcdef"

var nonce = strings.Repeat("ab", 32)

func userBody() string {
	return `{"report_id":"` + reportID + `","target_kind":"user","file_id":"` + fileID + `","reporter_nonce":"` + nonce + `"}`
}

func groupBody() string {
	return `{"report_id":"` + reportID + `","target_kind":"group","conversation_id":"conv-9","file_id":"` + fileID + `","reporter_nonce":"` + nonce + `"}`
}

const noRow = `{"rows":[]}`

func reporting(queries ...string) {
	oh.ResetHost()
	oh.Host.ClockMs = 1764000000000
	oh.Host.CallerJWT = "wallet-carol"
	oh.SetTestMailboxRefundKey()
	oh.Host.QueryResults = append([]string{finished, noRow}, queries...)
	oh.Host.TxResults = []string{oh.TxAuto, oh.TxAuto, oh.TxAuto}
	oh.FileStoredAs(fileID, "complete", oh.ReportSealedBytes)
}

// txHas: a statement holding fragment was sent in a transaction.
func txHas(fragment string) bool {
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, fragment) {
			return true
		}
	}
	return false
}

func TestReport_aUserReportIsKeptWithNobodyNamedAndTheReviewersWoken(t *testing.T) {
	// The reviewers, then the reviewers' notice not published yet.
	reporting(`{"rows":[{"user_id":"rev-1"}]}`, `{"rows":[]}`)
	oh.Host.PushDevicesOf = func(userID, _ string) []oh.PushDevice {
		return []oh.PushDevice{{UserID: userID, TopicID: oh.TestTopicOf(userID, "d1"), Provider: "apns", Tag: oh.TestTagOf(userID, "d1")}}
	}
	out := oh.RunMain(t, main, userBody())
	if !strings.Contains(out, `"ok":true`) || !strings.Contains(out, `"report_id":"`+reportID+`"`) {
		t.Fatalf("kept; got %s", out)
	}
	all := strings.Join(oh.Host.TxOps, "\n")
	// MUTATION: the reporter in the row, or a write record keyed on the caller beside the report.
	if strings.Contains(all, "carol") || strings.Contains(all, "idempotency_log") {
		t.Fatalf("no row names the reporter: %s", all)
	}
	if !strings.Contains(all, oh.ReporterCommit(nonce, "carol")) || !strings.Contains(all, fileID) {
		t.Fatalf("the commitment and the file: %s", all)
	}
	// The budget: a tag, an hour, never the report.
	tag := oh.ReportBudgetTag(oh.TestMailboxRefundKey(), "carol")
	if !txHas(tag) || !txHas("INSERT INTO report_budget") {
		t.Fatal("charged to the reporter's tag")
	}
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "report_budget") && strings.Contains(op, reportID) {
			t.Fatalf("the budget is never joined to a report: %s", op)
		}
	}
	oh.AssertPushesContentFree(t, "carol", reportID, fileID)
	if len(oh.Host.Pushes) == 0 || !strings.Contains(oh.Host.Pushes[0].Message, `"reports_pending"`) {
		t.Fatalf("a reports_pending wake; got %+v", oh.Host.Pushes)
	}
	// The reviewers' notice: published to report_reviewers, under the report's
	// id, its text naming no one. MUTATION: the notice dropped, or the reporter in its text.
	all = strings.Join(oh.Host.TxOps, "\n")
	if !strings.Contains(all, "INSERT INTO system_notices") || !strings.Contains(all, "FROM report_reviewers") {
		t.Fatalf("a notice to the reviewers; got %s", all)
	}
	for _, op := range oh.Host.TxOps {
		if strings.Contains(op, "INSERT INTO system_notices") && strings.Contains(op, "carol") {
			t.Fatalf("the notice names no one: %s", op)
		}
	}
}

func TestReport_sentAgainItIsAnsweredAsMadeAndChargedNothing(t *testing.T) {
	same := `{"rows":[{"sealed_file_id":"` + fileID + `","reporter_commit":"` + oh.ReporterCommit(nonce, "carol") + `","target_kind":"user","target_conversation_id":null}]}`
	reporting()
	oh.Host.QueryResults = []string{finished, same}
	out := oh.RunMain(t, main, userBody())
	if !strings.Contains(out, `"deduped":true`) || len(oh.Host.TxOps) != 0 {
		t.Fatalf("answered as made, nothing charged; got %s", out)
	}
	// Another account sending the same id: not its report.
	reporting()
	oh.Host.CallerJWT = "wallet-mallory"
	oh.Host.QueryResults = []string{`[{"user_id":"mallory","is_active":1}]`, same}
	if out := oh.RunMain(t, main, userBody()); !strings.Contains(out, "request_key_reused") {
		t.Fatalf("another's id is refused; got %s", out)
	}
}

func TestReport_aGroupReportIsKeptOnlyForAPublicGroup(t *testing.T) {
	reporting(`{"rows":[]}`)
	out := oh.RunMain(t, main, groupBody())
	if !strings.Contains(out, `"ok":true`) {
		t.Fatalf("kept; got %s", out)
	}
	// MUTATION: the public-group condition dropped — a private group's id at rest.
	if !txHas("COALESCE(c.is_public, 0) = 1") || !txHas("conv-9") {
		t.Fatal("inserted only while the group is a live public group")
	}
	reporting()
	oh.Host.TxResults = []string{oh.TxAuto, `{"committed":true,"results":[{"kind":"exec","rows_affected":0}]}`}
	if out := oh.RunMain(t, main, groupBody()); !strings.Contains(out, `"not_a_public_group"`) {
		t.Fatalf("refused by name; got %s", out)
	}
}

func TestReport_aFileOfAnotherSizeIsRefusedAndNothingIsKept(t *testing.T) {
	reporting()
	oh.FileStoredAs(fileID, "complete", oh.ReportSealedBytes-1)
	out := oh.RunMain(t, main, userBody())
	// MUTATION: the size not measured — a report of any size, a channel for anything.
	if !strings.Contains(out, "stored_size_differs") || txHas("INSERT INTO abuse_reports") {
		t.Fatalf("refused, nothing kept; got %s", out)
	}
	reporting()
	oh.FileStatRefusedAs(fileID, "NOT_FOUND")
	if out := oh.RunMain(t, main, userBody()); !strings.Contains(out, "file_not_stored") {
		t.Fatalf("a file the namespace does not hold; got %s", out)
	}
}

func TestReport_overTheBudgetItWaitsTheOldestHourOut(t *testing.T) {
	reporting(`{"rows":[{"h":` + "490000" + `}]}`)
	oh.Host.ClockMs = 490010 * 3600 * 1000
	oh.Host.TxResults = []string{`{"committed":true,"results":[{"kind":"exec","rows_affected":0},{"kind":"exec","rows_affected":0}]}`}
	out := oh.RunMain(t, main, userBody())
	// MUTATION: no budget — one account files reports without end.
	if !strings.Contains(out, `"RATE_LIMITED"`) || !strings.Contains(out, `"report_budget"`) || !strings.Contains(out, `"retry_after":50400`) {
		t.Fatalf("RATE_LIMITED report_budget, the oldest hour's end; got %s", out)
	}
	if txHas("INSERT INTO abuse_reports") || len(oh.FileStatCalls) != 0 {
		t.Fatal("nothing kept, nothing measured")
	}
	reporting()
	delete(oh.Host.Secrets, oh.MailboxRefundKeySecret)
	if out := oh.RunMain(t, main, userBody()); !strings.Contains(out, "NAMESPACE_MISCONFIGURED") {
		t.Fatalf("no key, no budget, by name; got %s", out)
	}
}

func TestReport_validation(t *testing.T) {
	for name, body := range map[string]string{
		"no uuid":           `{"report_id":"x","target_kind":"user","file_id":"` + fileID + `","reporter_nonce":"` + nonce + `"}`,
		"a message":         `{"report_id":"` + reportID + `","target_kind":"message","file_id":"` + fileID + `","reporter_nonce":"` + nonce + `"}`,
		"a user with group": `{"report_id":"` + reportID + `","target_kind":"user","conversation_id":"c","file_id":"` + fileID + `","reporter_nonce":"` + nonce + `"}`,
		"a group with none": `{"report_id":"` + reportID + `","target_kind":"group","file_id":"` + fileID + `","reporter_nonce":"` + nonce + `"}`,
		"a content id":      `{"report_id":"` + reportID + `","target_kind":"user","file_id":"bafy","reporter_nonce":"` + nonce + `"}`,
		"no nonce":          `{"report_id":"` + reportID + `","target_kind":"user","file_id":"` + fileID + `"}`,
	} {
		reporting()
		if out := oh.RunMain(t, main, body); !strings.Contains(out, `"VALIDATION_FAILED"`) {
			t.Fatalf("%s: refused; got %s", name, out)
		}
	}
}
