// abuse-report-admin — the reports people made, for the operator (`abuse_reports`, `report_reviewers`, migration 0324).
//
// internal: true — an admin caller only (`pnpm reports`, scripts/reports.mjs,
// and the review page `pnpm reports ui`, under the namespace's admin key). No
// client and no account reaches it.
//
// A REPORT IS A SEALED FILE this function never opens: the row says when,
// whether it is about a person or a public group, that group's id, the stored
// file's id and a commitment to the reporter — never a person (the no-pair
// rule). Who reported is inside the seal. The operator's script fetches the file
// with the admin session and opens it locally with the report key.
//
// Actions, one per call:
//
//	list           {open_only?}                          — newest first, open first; no plaintext
//	get            {report_id}                           — one row, with its file's id
//	close          {report_id, outcome: actioned|dismissed, note,
//	               notify?, reply_note?, reporter_user_id?, reporter_nonce?}
//	               — once (an operator write keyed on the report); with notify, the
//	               reporter is told "From AnChat" in one fixed text per outcome
//	               and the operator's optional words (300 characters)
//	reviewer-add   {username}                            — an account named to review reports
//	reviewer-remove{username}
//	reviewer-list  {}                                    — the reviewers, by id
//
// A reviewer is an account whose devices are woken (`reports_pending`, a
// wake carrying nothing but its type) when a report is made and when one has
// waited 20 hours. Found by its CURRENT username's directory tag, never stored
// by name.
//
// LOGGING: steps and counts only, never an account, a report id or a note.
package main

import (
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	Action    string `json:"action"`
	OpenOnly  bool   `json:"open_only"`
	ReportID  string `json:"report_id"`
	Outcome   string `json:"outcome"`
	Note      string `json:"note"`
	Username  string `json:"username"`
	Notify    bool   `json:"notify"`
	ReplyNote string `json:"reply_note"`
	// The reporter and the nonce the operator read from the opened seal: the
	// reply goes only to the account they prove against the row's commitment.
	ReporterUserID string `json:"reporter_user_id"`
	ReporterNonce  string `json:"reporter_nonce"`
}

const (
	listMax = 200
	noteMax = 500
)

const reportColumns = `report_id, target_kind, target_conversation_id, sealed_file_id,
	sealed_bytes, reporter_commit, created_at, status, closed_at, action_note, replied`

const (
	listAllSQL = `SELECT ` + reportColumns + ` FROM abuse_reports
		ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC, report_id LIMIT ?`
	listOpenSQL = `SELECT ` + reportColumns + ` FROM abuse_reports WHERE status = 'open'
		ORDER BY created_at DESC, report_id LIMIT ?`
	getSQL = `SELECT ` + reportColumns + ` FROM abuse_reports WHERE report_id = ?`
	// closeGuardSQL: the close's guard — an open report and, with a reply, the
	// reporter proven against the row's commitment, not told yet, and a live,
	// finished account. Args: report, notify (0|1), notify, commit, notify, reporter.
	closeGuardSQL = `EXISTS (SELECT 1 FROM abuse_reports WHERE report_id = ? AND status = 'open'
		AND (? = 0 OR (reporter_commit = ? AND replied = 0)))
		AND (? = 0 OR EXISTS (SELECT 1 FROM users WHERE user_id = ? AND is_active = 1 AND deleted_at IS NULL))`
	// replyRecipientSQL: the reply's one recipient, the account the operator
	// proved. Args: the account.
	replyRecipientSQL = `SELECT ? AS user_id`
	accountByTagSQL   = `SELECT user_id FROM users WHERE username_tag = ? AND is_active = 1 AND deleted_at IS NULL`
	reviewerAddSQL    = `INSERT INTO report_reviewers (user_id, created_at) VALUES (?, ?) ON CONFLICT (user_id) DO NOTHING`
	reviewerRemoveSQL = `DELETE FROM report_reviewers WHERE user_id = ?`
	reviewerListSQL   = `SELECT user_id, created_at FROM report_reviewers ORDER BY created_at, user_id`
)

type reportRow struct {
	ReportID             string  `json:"report_id"`
	TargetKind           string  `json:"target_kind"`
	TargetConversationID *string `json:"target_conversation_id"`
	SealedFileID         string  `json:"sealed_file_id"`
	SealedBytes          int64   `json:"sealed_bytes"`
	ReporterCommit       string  `json:"reporter_commit"`
	CreatedAt            int64   `json:"created_at"`
	Status               string  `json:"status"`
	ClosedAt             *int64  `json:"closed_at"`
	ActionNote           *string `json:"action_note"`
	Replied              int     `json:"replied"`
}

type reviewerRow struct {
	UserID    string `json:"user_id"`
	CreatedAt int64  `json:"created_at"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	switch req.Action {
	case "list":
		list(req)
	case "get":
		get(req)
	case "close":
		closeReport(req)
	case "reviewer-add", "reviewer-remove":
		reviewer(req)
	case "reviewer-list":
		reviewers()
	default:
		oh.AckError("VALIDATION_FAILED", "action is list, get, close, reviewer-add, reviewer-remove or reviewer-list", false)
	}
}

func list(req request) {
	sql := listAllSQL
	if req.OpenOnly {
		sql = listOpenSQL
	}
	var rows []reportRow
	if err := oh.DBQueryV2(sql, []interface{}{listMax}, &rows); err != nil {
		oh.AckDBError("abuse-report-admin: step:list", err)
		return
	}
	if rows == nil {
		rows = []reportRow{}
	}
	oh.AckOk(map[string]interface{}{"reports": rows})
}

func get(req request) {
	if !oh.IsUUIDv4(req.ReportID) {
		oh.AckError("VALIDATION_FAILED", "report_id is a report's id", false)
		return
	}
	var rows []reportRow
	if err := oh.DBQueryV2(getSQL, []interface{}{req.ReportID}, &rows); err != nil {
		oh.AckDBError("abuse-report-admin: step:get", err)
		return
	}
	if len(rows) == 0 {
		oh.AckReason("NOT_FOUND", "no_such_report", false, nil)
		return
	}
	oh.AckOk(map[string]interface{}{"report": rows[0]})
}

// The reply to the reporter (the owner's addition): one fixed text per outcome,
// never saying what was done to whom, and the operator's optional words under it.
const (
	replyTitle     = "About your report"
	replyActioned  = "We reviewed your report and took action. Thank you."
	replyDismissed = "We reviewed your report and found no breach of our Terms. Thank you."
	// replyNoteMax: the operator's optional words, in characters.
	replyNoteMax = 300
	// replyLifetimeMs: the reply is shown 30 days.
	replyLifetimeMs = int64(30) * 24 * 60 * 60 * 1000
)

// closeRequest tells one close from another under the report's id.
type closeRequest struct {
	ReportID       string `json:"report_id"`
	Outcome        string `json:"outcome"`
	Note           string `json:"note"`
	Notify         bool   `json:"notify"`
	ReplyNote      string `json:"reply_note"`
	ReporterUserID string `json:"reporter_user_id"`
	ReporterNonce  string `json:"reporter_nonce"`
}

// replyNoticeID draws the reply's notice id: random, never derived from the
// report, so nothing at rest ties the reporter's notice to the report.
func replyNoticeID() (string, bool) {
	h, ok := oh.NewHex32()
	if !ok {
		return "", false
	}
	b := []byte(h)
	b[12] = '4'
	b[16] = "89ab"[strings.IndexByte("0123456789abcdef", b[16])%4]
	h = string(b)
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32], true
}

// hourOf: a moment kept to its hour (the close's stamp): the reply's notice is
// published at its own instant, and a close at the same instant beside it
// would tell which report it answers.
func hourOf(ms int64) int64 { return ms - ms%(60*60*1000) }

// replyBody: the outcome's fixed text, and the operator's words under it.
func replyBody(outcome, note string) string {
	body := replyDismissed
	if outcome == "actioned" {
		body = replyActioned
	}
	if note != "" {
		body += "\n\n" + note
	}
	return body
}

// oneLine: required (or optional), one line of text, at most max characters.
func oneLine(name, s string, max int, required bool) string {
	if strings.TrimSpace(s) == "" {
		if required {
			return name + " is required"
		}
		return ""
	}
	if !utf8.ValidString(s) || utf8.RuneCountInString(s) > max {
		return name + " is at most " + strconv.Itoa(max) + " characters of text"
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return name + " is one line of text"
		}
	}
	return ""
}

// closeReport closes an open report once, as ONE operator write keyed on the
// report (oh.BeginOperatorWrite "report.close"): the close and, when asked, a
// notice "From AnChat" to the reporter (SystemNoticePublishWhereOps held to the
// write's guard). No row names the reporter: the operator, having opened the
// seal, names the reporter and the seal's nonce, and the reply goes only when
// they prove the row's commitment (oh.ReporterCommit) and the account is live
// and finished. The row keeps that it was told (`replied`), never to whom.
// Sent again it is answered as it was; a report closed already is refused
// `already_closed`, and no second reply goes.
func closeReport(req request) {
	if !oh.IsUUIDv4(req.ReportID) {
		oh.AckError("VALIDATION_FAILED", "report_id is a report's id", false)
		return
	}
	if req.Outcome != "actioned" && req.Outcome != "dismissed" {
		oh.AckError("VALIDATION_FAILED", "outcome is actioned or dismissed", false)
		return
	}
	note := strings.TrimSpace(req.Note)
	if p := oneLine("note", note, noteMax, true); p != "" {
		oh.AckError("VALIDATION_FAILED", p, false)
		return
	}
	replyNote := strings.TrimSpace(req.ReplyNote)
	if !req.Notify && (replyNote != "" || req.ReporterUserID != "" || req.ReporterNonce != "") {
		oh.AckError("VALIDATION_FAILED", "reply_note and the reporter go with notify", false)
		return
	}
	if req.Notify && (req.ReporterUserID == "" || len(req.ReporterUserID) > 64 || !oh.IsReporterNonce(req.ReporterNonce)) {
		oh.AckError("VALIDATION_FAILED", "notify names the reporter and the nonce the opened report holds", false)
		return
	}
	if p := oneLine("reply_note", replyNote, replyNoteMax, false); p != "" {
		oh.AckError("VALIDATION_FAILED", p, false)
		return
	}
	w, done := oh.BeginOperatorWrite("report.close", req.ReportID, closeRequest{
		ReportID: req.ReportID, Outcome: req.Outcome, Note: note, Notify: req.Notify, ReplyNote: replyNote,
		ReporterUserID: req.ReporterUserID, ReporterNonce: req.ReporterNonce,
	})
	if done {
		return
	}
	now := oh.NowMillis()
	notify, commit := 0, ""
	if req.Notify {
		notify, commit = 1, oh.ReporterCommit(req.ReporterNonce, req.ReporterUserID)
	}
	applied := w.Applied()
	change := []oh.DBOp{oh.Exec(`UPDATE abuse_reports SET status = ?, closed_at = ?, action_note = ?, replied = ?
		WHERE report_id = ? AND status = 'open' AND `+applied.SQL,
		append([]interface{}{req.Outcome, hourOf(now), note, notify, req.ReportID}, applied.Args...)...)}
	if req.Notify {
		id, ok := replyNoticeID()
		if !ok {
			oh.AckError("SERVER_ERROR", "the reply's id could not be drawn", true)
			return
		}
		notice := oh.SystemNotice{
			ID: id, Title: replyTitle, Body: replyBody(req.Outcome, replyNote),
			Audience: "report-reply", CreatedAt: now, ExpiresAt: now + replyLifetimeMs,
		}
		if p := oh.SystemNoticeProblem(notice); p != "" {
			oh.LogError("abuse-report-admin: the reply is malformed: " + p)
			oh.AckError("SERVER_ERROR", "the reply could not be built", false)
			return
		}
		change = append(change, oh.SystemNoticePublishWhereOps(notice,
			oh.Cond{SQL: replyRecipientSQL, Args: []interface{}{req.ReporterUserID}}, w.Key(), applied)...)
	}
	if w.Commit(oh.Write{
		Guard:  oh.Cond{SQL: closeGuardSQL, Args: []interface{}{req.ReportID, notify, commit, notify, req.ReporterUserID}},
		Change: change,
	}, oh.Done(map[string]interface{}{"report_id": req.ReportID, "status": req.Outcome, "notified": req.Notify}),
		oh.RefusedFrom(`CASE WHEN NOT EXISTS (SELECT 1 FROM abuse_reports WHERE report_id = ?)
			THEN `+oh.RefusalSQL("NOT_FOUND", "no_such_report")+`
			WHEN EXISTS (SELECT 1 FROM abuse_reports WHERE report_id = ? AND status <> 'open')
			THEN `+oh.RefusalSQL("CONFLICT", "already_closed")+`
			WHEN EXISTS (SELECT 1 FROM abuse_reports WHERE report_id = ? AND reporter_commit <> ?)
			THEN `+oh.RefusalSQL("CONFLICT", "reporter_not_proven")+`
			ELSE `+oh.RefusalSQL("NOT_FOUND", "reporter_gone")+` END`,
			req.ReportID, req.ReportID, req.ReportID, commit)) {
		oh.LogInfo("abuse-report-admin: a report closed as " + req.Outcome + ", reporter told " + strconv.FormatBool(req.Notify))
	}
}

// reviewerAccount is the finished, live account whose current username is
// `username`; ok=false when it has answered.
func reviewerAccount(username string) (string, bool) {
	norm, err := oh.NormalizeUsername(strings.TrimSpace(username))
	if err != nil {
		oh.AckError("VALIDATION_FAILED", "username must be a letter followed by letters, digits or underscores, 1-32 characters", false)
		return "", false
	}
	pepper, ok := oh.AckPepperOrFail("abuse-report-admin")
	if !ok {
		return "", false
	}
	tag, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormUsername, norm)
	if err != nil {
		oh.AckError("SERVER_ERROR", "could not tag the username", false)
		return "", false
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if err := oh.DBQueryV2(accountByTagSQL, []interface{}{tag}, &rows); err != nil {
		oh.AckDBError("abuse-report-admin: step:reviewer_read", err)
		return "", false
	}
	if len(rows) == 0 || rows[0].UserID == "" {
		oh.AckReason("NOT_FOUND", "no_such_account", false, nil)
		return "", false
	}
	return rows[0].UserID, true
}

func reviewer(req request) {
	userID, ok := reviewerAccount(req.Username)
	if !ok {
		return
	}
	op := oh.Exec(reviewerRemoveSQL, userID)
	if req.Action == "reviewer-add" {
		op = oh.Exec(reviewerAddSQL, userID, oh.NowMillis())
	}
	res, err := oh.DBTransaction([]oh.DBOp{op})
	if err != nil {
		oh.AckDBError("abuse-report-admin: step:"+req.Action, err)
		return
	}
	if len(res.Results) != 1 {
		oh.AckError("STORAGE_ERROR", "the change was not confirmed", true)
		return
	}
	changed := res.At(0).RowsAffected == 1
	oh.LogInfo("abuse-report-admin: " + req.Action + " changed=" + strconv.FormatBool(changed))
	oh.AckOk(map[string]interface{}{"user_id": userID, "changed": changed})
}

func reviewers() {
	var rows []reviewerRow
	if err := oh.DBQueryV2(reviewerListSQL, nil, &rows); err != nil {
		oh.AckDBError("abuse-report-admin: step:reviewer_list", err)
		return
	}
	if rows == nil {
		rows = []reviewerRow{}
	}
	oh.AckOk(map[string]interface{}{"reviewers": rows})
}
