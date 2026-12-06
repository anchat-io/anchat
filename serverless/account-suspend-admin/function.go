// account-suspend-admin — the operator suspends an account, and lifts it (`account_suspensions`, `account_suspension_actions`, migration 0324).
//
// internal: true — an admin caller only (`pnpm suspend`, scripts/suspend.mjs,
// and the review page `pnpm reports ui`, under the namespace's admin key). No
// client and no account reaches it.
//
// A SUSPENSION DELETES NOTHING (the owner's line): the account keeps every row
// it holds, reads its chats, receives, leaves and removes its own devices. The
// router refuses it the rest (oh.OpOpenToSuspended), directory-find no longer
// finds it, and new doors and intro tokens are refused to it. It is reversible:
// `lift`.
//
// Actions, one per call:
//
//	find    {username} | {user_id}                               — the account and its suspension; nothing written
//	suspend {action_id, username|user_id, reason, days?, report_id?, note} — idempotent by action_id
//	lift    {action_id, username|user_id, note}                  — idempotent by action_id
//	list    {}                                                   — the suspensions that hold
//
// An account is named by its CURRENT username (its directory tag, under
// USERNAME_PEPPER: the name is never stored or logged) or by its id (what a
// report's seal names, opened by the operator's script).
//
// A SUSPEND is ONE operator write (oh.BeginOperatorWrite) on the account's own
// topic `user/<id>/account`: the row (written again over a lifted one), the
// action's log row with the operator's note, a notice "From AnChat" to the
// account (its id the action's), and `account.suspended` {user_id, reason,
// until} at the topic's seq, which the row keeps (`seq`) for the snapshot.
// Guarded on a live account with no suspension holding: one that holds is
// refused `already_suspended` (lift it first).
//
// A LIFT is the same shape: the row lifted (lifted_at, the note), the log row,
// the suspension's notice withdrawn (SystemNoticeWithdrawWhereOps), a notice that
// the account is active again, and `account.reinstated` {user_id}. Guarded on a
// suspension not lifted yet (one whose `until` passed is lifted all the same:
// the device's row is cleared and its notice withdrawn); none is refused
// `not_suspended`.
//
// LOGGING: steps only, never an account, a username or a note.
package main

import (
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

type request struct {
	Action   string `json:"action"`
	ActionID string `json:"action_id"`
	Username string `json:"username"`
	UserID   string `json:"user_id"`
	Reason   string `json:"reason"`
	Days     int    `json:"days"`
	ReportID string `json:"report_id"`
	Note     string `json:"note"`
}

// suspendRequest / liftRequest tell one action from another under its id.
type suspendRequest struct {
	ActionID string `json:"action_id"`
	UserID   string `json:"user_id"`
	Reason   string `json:"reason"`
	Days     int    `json:"days"`
	ReportID string `json:"report_id"`
	Note     string `json:"note"`
}

type liftRequest struct {
	ActionID string `json:"action_id"`
	UserID   string `json:"user_id"`
	Note     string `json:"note"`
}

const (
	// noteMax: the operator's note, in characters.
	noteMax = 500
	// daysMax: the longest suspension with an end; none named is until lifted.
	daysMax = 365
	dayMs   = int64(24 * 60 * 60 * 1000)
	listMax = 500
	// liftNoticeMs: the "active again" notice is shown 30 days.
	liftNoticeMs = 30 * dayMs
)

const (
	accountByTagSQL = `SELECT user_id FROM users WHERE username_tag = ? AND deleted_at IS NULL`
	accountByIDSQL  = `SELECT user_id FROM users WHERE user_id = ? AND deleted_at IS NULL`
	suspensionSQL   = `SELECT s.reason, s.until, s.suspended_at, s.lifted_at, s.report_id, s.notice_id,
		(` + oh.SuspensionHoldsSQL + `) AS holds
		FROM account_suspensions s WHERE s.user_id = ?`
	listSQL = `SELECT s.user_id, s.reason, s.until, s.suspended_at, s.report_id FROM account_suspensions s
		WHERE ` + oh.SuspensionHoldsSQL + ` ORDER BY s.suspended_at DESC, s.user_id LIMIT ?`

	// liveSQL / notHeldSQL: the suspend's guard. Args: the account, the account.
	suspendGuardSQL = `EXISTS (SELECT 1 FROM users WHERE user_id = ? AND deleted_at IS NULL)
		AND NOT EXISTS (SELECT 1 FROM account_suspensions s WHERE s.user_id = ? AND ` + oh.SuspensionHoldsSQL + `)`
	// liftGuardSQL: a suspension not lifted yet. Args: the account.
	liftGuardSQL = `EXISTS (SELECT 1 FROM account_suspensions WHERE user_id = ? AND lifted_at IS NULL)`
	// recipientSQL: the notice's one recipient. Args: the account.
	recipientSQL = `SELECT ? AS user_id`
)

type suspensionRow struct {
	Reason      string  `json:"reason"`
	Until       *int64  `json:"until"`
	SuspendedAt int64   `json:"suspended_at"`
	LiftedAt    *int64  `json:"lifted_at"`
	ReportID    *string `json:"report_id"`
	NoticeID    string  `json:"notice_id"`
	Holds       int     `json:"holds"`
}

type listRow struct {
	UserID      string  `json:"user_id"`
	Reason      string  `json:"reason"`
	Until       *int64  `json:"until"`
	SuspendedAt int64   `json:"suspended_at"`
	ReportID    *string `json:"report_id"`
}

func main() {
	var req request
	if !oh.ReadStdin(&req) {
		oh.AckError("VALIDATION_FAILED", "invalid JSON", false)
		return
	}
	switch req.Action {
	case "find":
		find(req)
	case "suspend":
		suspend(req)
	case "lift":
		lift(req)
	case "list":
		list()
	default:
		oh.AckError("VALIDATION_FAILED", "action is find, suspend, lift or list", false)
	}
}

// account is the live account the request names (its username or its id);
// ok=false when it has answered.
func account(req request) (string, bool) {
	username := strings.TrimSpace(req.Username)
	if (username == "") == (req.UserID == "") {
		oh.AckError("VALIDATION_FAILED", "name the account by username or by user_id, one of them", false)
		return "", false
	}
	sql, arg := accountByIDSQL, req.UserID
	if username != "" {
		norm, err := oh.NormalizeUsername(username)
		if err != nil {
			oh.AckError("VALIDATION_FAILED", "username must be a letter followed by letters, digits or underscores, 1-32 characters", false)
			return "", false
		}
		pepper, ok := oh.AckPepperOrFail("account-suspend-admin")
		if !ok {
			return "", false
		}
		tag, err := introvoprf.DirectoryTagOf(pepper, introvoprf.FormUsername, norm)
		if err != nil {
			oh.AckError("SERVER_ERROR", "could not tag the username", false)
			return "", false
		}
		sql, arg = accountByTagSQL, tag
	} else if len(req.UserID) > 64 {
		oh.AckError("VALIDATION_FAILED", "user_id is at most 64 characters", false)
		return "", false
	}
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if err := oh.DBQueryV2(sql, []interface{}{arg}, &rows); err != nil {
		oh.AckDBError("account-suspend-admin: step:account_read", err)
		return "", false
	}
	if len(rows) == 0 || rows[0].UserID == "" {
		oh.AckReason("NOT_FOUND", "no_such_account", false, nil)
		return "", false
	}
	return rows[0].UserID, true
}

// suspensionOf reads the account's row; found=false when it has none.
func suspensionOf(userID string) (row suspensionRow, found, ok bool) {
	var rows []suspensionRow
	if err := oh.DBQueryV2(suspensionSQL, []interface{}{userID}, &rows); err != nil {
		oh.AckDBError("account-suspend-admin: step:suspension_read", err)
		return row, false, false
	}
	if len(rows) == 0 {
		return row, false, true
	}
	return rows[0], true, true
}

func find(req request) {
	userID, ok := account(req)
	if !ok {
		return
	}
	row, found, ok := suspensionOf(userID)
	if !ok {
		return
	}
	var suspension interface{}
	if found {
		suspension = map[string]interface{}{
			"holds": row.Holds == 1, "reason": row.Reason, "until": row.Until,
			"suspended_at": row.SuspendedAt, "lifted_at": row.LiftedAt, "report_id": row.ReportID,
		}
	}
	oh.AckOk(map[string]interface{}{"user_id": userID, "suspension": suspension})
}

// noteProblem: the operator's note is required, one line, at most noteMax characters.
func noteProblem(note string) string {
	if strings.TrimSpace(note) == "" {
		return "note is required"
	}
	if !utf8.ValidString(note) || utf8.RuneCountInString(note) > noteMax {
		return "note is at most " + strconv.Itoa(noteMax) + " characters of text"
	}
	for _, r := range note {
		if unicode.IsControl(r) {
			return "note is one line of text"
		}
	}
	return ""
}

// reasonWords: what the notice says the suspension is for.
var reasonWords = map[string]string{
	"spam":           "sending spam",
	"impersonation":  "pretending to be AnChat or someone else",
	"asks_for_words": "asking people for their recovery words or wallet",
	"scam":           "a scam",
	"harassment":     "harassment",
	"illegal":        "illegal content",
	"other":          "breaking the Terms of Use",
}

const appealLine = " You can still read your chats, but you cannot send to public groups or reach new people. To appeal, write to abuse@anchat.io."

// suspendNoticeBody is the notice's text: the reason in plain words, until when
// (UTC, a date), how to appeal. Fixed words only.
func suspendNoticeBody(reason string, until int64) string {
	when := "until AnChat lifts it"
	if until > 0 {
		when = "until " + time.UnixMilli(until).UTC().Format("2 January 2006")
	}
	return "AnChat suspended your account " + when + " for " + reasonWords[reason] + "." + appealLine
}

func suspend(req request) {
	if !oh.IsNoticeID(req.ActionID) || !oh.IsUUIDv4(req.ActionID) {
		oh.AckError("VALIDATION_FAILED", "action_id is a UUIDv4 in lower case", false)
		return
	}
	if !oh.IsReportKind(req.Reason) {
		oh.AckError("VALIDATION_FAILED", "reason is "+strings.Join(oh.ReportKinds, ", "), false)
		return
	}
	if req.Days < 0 || req.Days > daysMax {
		oh.AckError("VALIDATION_FAILED", "days is 1-"+strconv.Itoa(daysMax)+", or none for until lifted", false)
		return
	}
	if req.ReportID != "" && !oh.IsUUIDv4(req.ReportID) {
		oh.AckError("VALIDATION_FAILED", "report_id is a report's id", false)
		return
	}
	if p := noteProblem(req.Note); p != "" {
		oh.AckError("VALIDATION_FAILED", p, false)
		return
	}
	userID, ok := account(req)
	if !ok {
		return
	}
	w, done := oh.BeginOperatorWrite("account.suspend", req.ActionID, suspendRequest{
		ActionID: req.ActionID, UserID: userID, Reason: req.Reason, Days: req.Days, ReportID: req.ReportID, Note: req.Note,
	})
	if done {
		return
	}

	now := oh.NowMillis()
	var until, untilArg interface{}
	untilMs := int64(0)
	expires := now + oh.SystemNoticeMaxLifetimeMs
	if req.Days > 0 {
		untilMs = now + int64(req.Days)*dayMs
		until, untilArg = untilMs, untilMs
		if untilMs < expires {
			expires = untilMs
		}
	}
	var report interface{}
	if req.ReportID != "" {
		report = req.ReportID
	}
	notice := oh.SystemNotice{
		ID: req.ActionID, Title: "Your account is suspended", Body: suspendNoticeBody(req.Reason, untilMs),
		Audience: "suspension", CreatedAt: now, ExpiresAt: expires,
	}
	if p := oh.SystemNoticeProblem(notice); p != "" {
		oh.LogError("account-suspend-admin: the notice is malformed: " + p)
		oh.AckError("SERVER_ERROR", "the suspension's notice could not be built", false)
		return
	}
	home := "user/" + userID + "/account"
	applied := w.Applied()
	change := oh.SystemNoticePublishWhereOps(notice, oh.Cond{SQL: recipientSQL, Args: []interface{}{userID}}, w.Key(), applied)
	change = append(change,
		oh.Exec(`INSERT INTO account_suspensions
			(user_id, reason, note, report_id, suspended_at, until, lifted_at, lift_note, notice_id, seq)
			SELECT ?, ?, ?, ?, ?, ?, NULL, NULL, ?, `+oh.SeqRefSQL()+` WHERE `+applied.SQL+`
			ON CONFLICT (user_id) DO UPDATE SET reason = excluded.reason, note = excluded.note,
			  report_id = excluded.report_id, suspended_at = excluded.suspended_at, until = excluded.until,
			  lifted_at = NULL, lift_note = NULL, notice_id = excluded.notice_id, seq = excluded.seq`,
			append([]interface{}{userID, req.Reason, req.Note, report, now, untilArg, req.ActionID, home}, applied.Args...)...),
		oh.Exec(`INSERT INTO account_suspension_actions (action_id, user_id, action, reason, until, report_id, note, created_at)
			SELECT ?, ?, 'suspend', ?, ?, ?, ?, ? WHERE `+applied.SQL,
			append([]interface{}{req.ActionID, userID, req.Reason, untilArg, report, req.Note, now}, applied.Args...)...),
	)
	data := map[string]interface{}{"user_id": userID, "reason": req.Reason, "until": until}
	if w.Commit(oh.Write{
		Home:   home,
		Guard:  oh.Cond{SQL: suspendGuardSQL, Args: []interface{}{userID, userID}},
		Change: change,
		Event:  w.Event(home, oh.EventAccountSuspended, data, map[string]string{"user_id": userID}, oh.StampServerSeq),
	}, oh.Done(map[string]interface{}{"action_id": req.ActionID, "user_id": userID, "until": until}),
		oh.RefusedFrom(`CASE WHEN EXISTS (SELECT 1 FROM users WHERE user_id = ? AND deleted_at IS NULL)
			THEN `+oh.RefusalSQL("CONFLICT", "already_suspended")+`
			ELSE `+oh.RefusalSQL("NOT_FOUND", "no_such_account")+` END`, userID)) {
		oh.LogInfo("account-suspend-admin: suspended; reason " + req.Reason + ", days " + strconv.Itoa(req.Days))
	}
}

func lift(req request) {
	if !oh.IsNoticeID(req.ActionID) || !oh.IsUUIDv4(req.ActionID) {
		oh.AckError("VALIDATION_FAILED", "action_id is a UUIDv4 in lower case", false)
		return
	}
	if p := noteProblem(req.Note); p != "" {
		oh.AckError("VALIDATION_FAILED", p, false)
		return
	}
	userID, ok := account(req)
	if !ok {
		return
	}
	w, done := oh.BeginOperatorWrite("account.lift", req.ActionID, liftRequest{ActionID: req.ActionID, UserID: userID, Note: req.Note})
	if done {
		return
	}
	row, found, ok := suspensionOf(userID)
	if !ok {
		return
	}
	if !found || row.LiftedAt != nil {
		oh.AckReason("NOT_FOUND", "not_suspended", false, nil)
		return
	}
	now := oh.NowMillis()
	notice := oh.SystemNotice{
		ID: req.ActionID, Title: "Your account is active again",
		Body:     "AnChat lifted the suspension of your account. Everything works as before.",
		Audience: "suspension", CreatedAt: now, ExpiresAt: now + liftNoticeMs,
	}
	home := "user/" + userID + "/account"
	applied := w.Applied()
	change := oh.SystemNoticeWithdrawWhereOps(row.NoticeID, now, w.Key(), applied)
	change = append(change, oh.SystemNoticePublishWhereOps(notice, oh.Cond{SQL: recipientSQL, Args: []interface{}{userID}}, w.Key(), applied)...)
	change = append(change,
		oh.Exec(`UPDATE account_suspensions SET lifted_at = ?, lift_note = ?, seq = `+oh.SeqRefSQL()+`
			WHERE user_id = ? AND lifted_at IS NULL AND `+applied.SQL,
			append([]interface{}{now, req.Note, home, userID}, applied.Args...)...),
		oh.Exec(`INSERT INTO account_suspension_actions (action_id, user_id, action, reason, until, report_id, note, created_at)
			SELECT ?, ?, 'lift', NULL, NULL, NULL, ?, ? WHERE `+applied.SQL,
			append([]interface{}{req.ActionID, userID, req.Note, now}, applied.Args...)...),
	)
	if w.Commit(oh.Write{
		Home:   home,
		Guard:  oh.Cond{SQL: liftGuardSQL, Args: []interface{}{userID}},
		Change: change,
		Event:  w.Event(home, oh.EventAccountReinstated, map[string]interface{}{"user_id": userID}, map[string]string{"user_id": userID}, oh.StampServerSeq),
	}, oh.Done(map[string]interface{}{"action_id": req.ActionID, "user_id": userID}), oh.Refused("NOT_FOUND", "not_suspended")) {
		oh.LogInfo("account-suspend-admin: lifted")
	}
}

func list() {
	var rows []listRow
	if err := oh.DBQueryV2(listSQL, []interface{}{listMax}, &rows); err != nil {
		oh.AckDBError("account-suspend-admin: step:list", err)
		return
	}
	if rows == nil {
		rows = []listRow{}
	}
	oh.AckOk(map[string]interface{}{"suspensions": rows})
}
