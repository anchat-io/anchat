// report-create — handler for `report.create`.
//
// One report a person made about a USER or a PUBLIC GROUP, never a message.
// What the reporter wrote — the kind, the description, up to 3 screenshots
// and the target itself — was sealed on the phone to the operator's report key
// and uploaded as a stored file of exactly oh.ReportSealedBytes; the request
// names that file and nothing it holds:
//
//	{report_id, target_kind: "user"|"group", conversation_id (a group only), file_id}
//
// THE SERVER KEEPS NO PERSON (the no-pair rule): when, whether the report is
// about a person or a public group, that group's id, the file, and the
// reporter's COMMITMENT (oh.ReporterCommit over a nonce that is inside the seal
// alone). Who reported, and whom a report about a person names, are in the
// seal. The budget is kept apart, under an HMAC tag of the reporter, by the
// hour (oh.AckReportBudgetSpent), and never joined to a report.
//
// A finished account (RequireFinishedCaller), behind the router, NOT open to a
// pending device. Open to a SUSPENDED account (oh.OpOpenToSuspended): a person
// suspended can still report abuse against them.
//
// ONCE, HOWEVER OFTEN IT IS SENT, keyed by the report's own row, not by a
// write record: a record's key is a digest of the caller and the report id,
// which would name the reporter beside the report for its log's life. So:
//   - a report id held already, with this file and commitment, is answered as
//     made (`deduped`) and charged nothing; with another, CONFLICT
//     request_key_reused;
//   - the budget, 10 a day (RATE_LIMITED with `retry_after`);
//   - the file measured (oh.AckStoredFileSizeIs): held, complete and exactly the
//     report's size, or refused by name;
//   - a group report: inserted only while the group is a live PUBLIC group
//     (`not_a_public_group`, final);
//   - a constraint the insert breaks (the same id raced in, or a file another
//     report names) is read back: the same report is answered as made, another
//     is CONFLICT `file_taken`.
//
// After a NEW report is kept, every reviewer's devices are woken with a
// `reports_pending` wake that carries nothing but its type
// (oh.WakeReportReviewers). A wake that does not go is said and left to the
// prune's reminder; the report stands either way. Each reviewer also gets a
// notice "From AnChat" in their Notices: the push
// alone was gone once dismissed. The notice is the report's own (its id), names
// nothing about the report, and a retry publishes it once.
//
// LOGGING: steps only, never an account, a group or a file id.
package main

import (
	"strconv"

	oh "anchat/serverless/oramahost"
)

type request struct {
	ReportID       string `json:"report_id"`
	TargetKind     string `json:"target_kind"`
	ConversationID string `json:"conversation_id"`
	FileID         string `json:"file_id"`
	ReporterNonce  string `json:"reporter_nonce"`
}

// publicGroupSQL: the conversation `?` is a live public group. Args: the group.
const publicGroupSQL = `EXISTS (SELECT 1 FROM conversations c WHERE c.conversation_id = ?
	AND c.conversation_type = 'GROUP' AND COALESCE(c.is_public, 0) = 1 AND c.deleted_at IS NULL)`

const (
	heldSQL       = `SELECT sealed_file_id, reporter_commit, target_kind, target_conversation_id FROM abuse_reports WHERE report_id = ?`
	insertUserSQL = `INSERT INTO abuse_reports
		(report_id, target_kind, target_conversation_id, sealed_file_id, sealed_bytes, reporter_commit, created_at, status)
		VALUES (?, 'user', NULL, ?, ?, ?, ?, 'open')`
	insertGroupSQL = `INSERT INTO abuse_reports
		(report_id, target_kind, target_conversation_id, sealed_file_id, sealed_bytes, reporter_commit, created_at, status)
		SELECT ?, 'group', ?, ?, ?, ?, ?, 'open' WHERE ` + publicGroupSQL
)

type heldRow struct {
	FileID         string  `json:"sealed_file_id"`
	Commit         string  `json:"reporter_commit"`
	TargetKind     string  `json:"target_kind"`
	ConversationID *string `json:"target_conversation_id"`
}

// held reads the report row under the id; found=false when none; ok=false when it answered.
func held(id string) (row heldRow, found, ok bool) {
	var rows []heldRow
	if err := oh.DBQueryV2(heldSQL, []interface{}{id}, &rows); err != nil {
		oh.AckDBError("report-create: step:held_read", err)
		return row, false, false
	}
	if len(rows) == 0 {
		return row, false, true
	}
	return rows[0], true, true
}

// sameReport: the row holds this request (its file, its commitment, its target).
func sameReport(r heldRow, req request, commit string) bool {
	group := ""
	if r.ConversationID != nil {
		group = *r.ConversationID
	}
	return r.FileID == req.FileID && r.Commit == commit && r.TargetKind == req.TargetKind && group == req.ConversationID
}

// answerHeld answers a request whose id a row holds.
func answerHeld(r heldRow, req request, commit, takenReason string) {
	if sameReport(r, req, commit) {
		oh.AckOk(map[string]interface{}{"report_id": req.ReportID, "deduped": true})
		return
	}
	oh.AckReason("CONFLICT", takenReason, false, nil)
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	caller, ok := oh.RequireFinishedCaller()
	if !ok {
		return
	}
	if !oh.IsUUIDv4(req.ReportID) {
		oh.AckReason("VALIDATION_FAILED", "report_id", false, nil)
		return
	}
	switch req.TargetKind {
	case "user":
		if req.ConversationID != "" {
			oh.AckReason("VALIDATION_FAILED", "conversation_id", false, nil)
			return
		}
	case "group":
		if req.ConversationID == "" || len(req.ConversationID) > 64 {
			oh.AckReason("VALIDATION_FAILED", "conversation_id", false, nil)
			return
		}
	default:
		oh.AckReason("VALIDATION_FAILED", "target_kind", false, nil)
		return
	}
	if !oh.ValidFileID(req.FileID) {
		oh.AckReason("VALIDATION_FAILED", "file_id", false, nil)
		return
	}
	if !oh.IsReporterNonce(req.ReporterNonce) {
		oh.AckReason("VALIDATION_FAILED", "reporter_nonce", false, nil)
		return
	}
	commit := oh.ReporterCommit(req.ReporterNonce, caller)

	// First: a report made and sent again is answered as made, charged nothing.
	row, found, ok := held(req.ReportID)
	if !ok {
		return
	}
	if found {
		answerHeld(row, req, commit, "request_key_reused")
		return
	}
	if !oh.AckReportBudgetSpent(caller) {
		return
	}
	if !oh.AckStoredFileSizeIs(req.FileID, oh.ReportSealedBytes, "report") {
		return
	}

	now := oh.NowMillis()
	op := oh.Exec(insertUserSQL, req.ReportID, req.FileID, int64(oh.ReportSealedBytes), commit, now)
	if req.TargetKind == "group" {
		op = oh.Exec(insertGroupSQL, req.ReportID, req.ConversationID, req.FileID, int64(oh.ReportSealedBytes),
			commit, now, req.ConversationID)
	}
	res, err := oh.DBTransaction([]oh.DBOp{op})
	if err != nil {
		if oh.ConstraintFailedAt(err, 0) {
			// Raced by the same request, or a file another report names.
			row, found, ok := held(req.ReportID)
			if !ok {
				return
			}
			if found {
				answerHeld(row, req, commit, "request_key_reused")
				return
			}
			oh.AckReason("CONFLICT", "file_taken", false, nil)
			return
		}
		oh.AckDBError("report-create: step:insert", err)
		return
	}
	if len(res.Results) != 1 {
		oh.AckError("STORAGE_ERROR", "the report was not confirmed", true)
		return
	}
	if res.At(0).RowsAffected != 1 {
		oh.AckReason("NOT_FOUND", "not_a_public_group", false, nil)
		return
	}
	oh.AckOk(map[string]interface{}{"report_id": req.ReportID})
	woken, werr := oh.WakeReportReviewers("report-create")
	if werr != nil {
		oh.LogError("report-create: reviewers not woken: " + werr.Error())
	} else {
		oh.LogInfo("report-create: kept; " + strconv.Itoa(woken) + " reviewer device(s) woken")
	}
	noticeReviewers(req.ReportID, now)
}

// reviewerNoticeLifetimeMs: how long the reviewers' notice of a report is kept (7 days).
const reviewerNoticeLifetimeMs = int64(7) * 24 * 60 * 60 * 1000

// noticeReviewers publishes, to every account in report_reviewers, a notice that a report
// waits for review: no report id, no account, no group in its text. Its id is the report's,
// so a retry of the same report publishes nothing new (the insert is guarded on the id). A
// failure is said and left: the report stands, and the push still goes.
func noticeReviewers(reportID string, now int64) {
	n := oh.SystemNotice{
		ID:        reportID,
		Title:     "A report to review",
		Body:      "A new report is waiting for review. Open the review page to read it.",
		Audience:  "report reviewers",
		CreatedAt: now,
		ExpiresAt: now + reviewerNoticeLifetimeMs,
	}
	key := oh.SystemNoticeChangeKey(oh.SystemNoticePublished, n.ID)
	// Published once: a retry of the same report finds its notice and only drains its wakes.
	// (Not a guard inside the write: the write's condition holds every statement, and the
	// notice's own insert would turn it false for the recipients' insert after it.)
	var held []struct {
		NoticeID string `json:"notice_id"`
	}
	if err := oh.DBQueryV2(`SELECT notice_id FROM system_notices WHERE notice_id = ?`, []interface{}{n.ID}, &held); err != nil {
		oh.LogError("report-create: reviewers' notice not read: " + err.Error())
		return
	}
	if len(held) > 0 {
		if err := oh.SendSystemNoticeWakes(key); err != nil {
			oh.LogError("report-create: reviewers' notice wakes left to the sweep: " + err.Error())
		}
		return
	}
	ops := oh.SystemNoticePublishWhereOps(n,
		oh.Cond{SQL: `SELECT user_id FROM report_reviewers`},
		key,
		oh.Always())
	ops = append(ops, oh.AppendOwedEventsOps(key)...)
	if _, err := oh.DBTransaction(ops); err != nil {
		oh.LogError("report-create: reviewers' notice not published: " + err.Error())
		return
	}
	if err := oh.SendSystemNoticeWakes(key); err != nil {
		oh.LogError("report-create: reviewers' notice wakes left to the sweep: " + err.Error())
	}
}
