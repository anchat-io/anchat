package oramahost

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
)

// IN-APP REPORTS (table of migration 0324).
//
// A report is about a USER or a PUBLIC GROUP, never a message. The phone seals
// everything the reporter wrote — the kind, the description, up to 3
// screenshots and the target — to the operator's report key and uploads it as a
// STORED FILE of exactly ReportSealedBytes: two seals to one key
// (`seal_to_key`, label `anchat-report-v1`), each a class of the core's largest,
// 1 MiB, so every report is the same size whatever it holds. The socket's
// frame (256 KiB, rpc-router `ws_max_frame_bytes`) could not carry it, nor
// should a database row: `report.create` names the file, and the server
// measures it (AckStoredFileSizeIs) before it keeps the row.
//
// In the clear the server holds when, whether the report is about a person or
// a public group, and that group's id. Who reported, and whom a report about a
// person names, are inside the seal (the no-pair rule: no row names a person
// beside a report); the operator's script counts reports after opening them.

// ReportSealParts and ReportSealPartBytes: a report is ReportSealParts seals
// of ReportSealPartBytes each (the crypto core's largest class,
// SEAL_MAX_CLASS_BYTES), back to back. The client's constants
// (src/features/reports/reportSeal.ts) are held equal by
// tests/specs/report-seal.test.ts.
const (
	ReportSealParts     = 2
	ReportSealPartBytes = 1 << 20
	ReportSealedBytes   = ReportSealParts * ReportSealPartBytes
)

// THE REPORT BUDGET: ten reports a day per reporter (the plan's figure), kept
// APART from the reports so no row names a reporter beside a report (the
// no-pair rule): `report_budget` holds an HMAC tag of the account, an hour and
// a count. The key is the namespace's MAILBOX_REFUND_KEY, under a label of its
// own: the key of the counters that must not name what they count (the
// per-door storage counters), which is this counter's purpose exactly;
// USERNAME_PEPPER is the key of the public-name tags the directory answers
// for, and a budget is not a name. Hours, never instants: the stamp cannot be
// matched to a report's `created_at`. The day is the 24 hours before the
// current one ends. Starting values, configuration, not protocol.
const (
	ReportsPerDay = 10
	// reportBudgetLabel separates this tag from every other the key makes.
	reportBudgetLabel = "anchat-report-budget-v1"
	reportBudgetHours = 24
)

// ReasonReportBudget — the reason of a RATE_LIMITED report, with
// `retry_after` (seconds). Retryable: the outbox keeps the report and sends it
// again when the server named.
const ReasonReportBudget = "report_budget"

// ReportBudgetTag is the budget's key of an account: hex(HMAC(K, label ‖ 0 ‖ id)[:16]).
func ReportBudgetTag(key []byte, userID string) string {
	return hex.EncodeToString(refundMAC(key, reportBudgetLabel, userID))
}

const (
	// reportBudgetPruneSQL: a tag's hours that left the day. Args: tag, the oldest hour kept - 1.
	reportBudgetPruneSQL = `DELETE FROM report_budget WHERE tag = ? AND hour <= ?`
	// reportBudgetSpendSQL counts and records in ONE statement (the lookups' rule):
	// rows_affected 1 is spent, 0 is over the budget. Args: tag, hour, tag, oldest hour - 1, limit.
	reportBudgetSpendSQL = `INSERT INTO report_budget (tag, hour, n)
		SELECT ?, ?, 1 WHERE (SELECT COALESCE(SUM(n), 0) FROM report_budget WHERE tag = ? AND hour > ?) < ?
		ON CONFLICT (tag, hour) DO UPDATE SET n = n + 1`
	// reportBudgetOldestSQL: the oldest hour still counted. Args: tag, oldest hour - 1.
	reportBudgetOldestSQL = `SELECT COALESCE(MIN(hour), 0) AS h FROM report_budget WHERE tag = ? AND hour > ?`
	// ReportBudgetSweepSQL: every tag's hours that left the day (the prune). Args: oldest hour - 1.
	ReportBudgetSweepSQL = `DELETE FROM report_budget WHERE hour <= ?`
)

// ReportBudgetHourOf is the hour a stamp falls in (epoch hours).
func ReportBudgetHourOf(ms int64) int64 { return ms / userLookupHourMs }

// ReportBudgetFirstKept is the oldest hour the day counts at `ms`.
func ReportBudgetFirstKept(ms int64) int64 { return ReportBudgetHourOf(ms) - reportBudgetHours + 1 }

// AckReportBudgetSpent charges one report to the reporter's tag and reports
// true when it may go on; over budget it has answered RATE_LIMITED with
// `retry_after` (when the oldest counted hour leaves the day), the key missing
// NAMESPACE_MISCONFIGURED, a host failure STORAGE_ERROR.
func AckReportBudgetSpent(userID string) bool {
	key, reason := MailboxRefundKey()
	if reason != "" {
		AckMailboxRefundKeyRefusal(reason)
		return false
	}
	tag := ReportBudgetTag(key, userID)
	now := NowMillis()
	hour := ReportBudgetHourOf(now)
	floor := ReportBudgetFirstKept(now) - 1
	res, err := DBTransaction([]DBOp{
		Exec(reportBudgetPruneSQL, tag, floor),
		Exec(reportBudgetSpendSQL, tag, hour, tag, floor, ReportsPerDay),
	})
	if err != nil {
		AckDBError("report-create: step:budget_failed", err)
		return false
	}
	if len(res.Results) != 2 {
		AckError("STORAGE_ERROR", "the report budget was not confirmed", true)
		return false
	}
	if res.At(1).RowsAffected == 1 {
		return true
	}
	var rows []struct {
		H int64 `json:"h"`
	}
	if err := DBQueryV2(reportBudgetOldestSQL, []interface{}{tag, floor}, &rows); err != nil || len(rows) != 1 {
		AckError("STORAGE_ERROR", "the report budget could not be read", true)
		return false
	}
	retry := int(((rows[0].H+reportBudgetHours)*userLookupHourMs - now + 999) / 1000)
	if retry < 1 {
		retry = 1
	}
	AckReason("RATE_LIMITED", ReasonReportBudget, true, map[string]interface{}{"retry_after": retry})
	return false
}

// THE REPORTER'S COMMITMENT. The row names no reporter; the seal does, with a
// 32-byte nonce the phone drew (64 hex). report-create keeps
// ReporterCommit(nonce, caller): without the nonce, which is in the seal alone,
// nobody can test an account against it. The operator, having opened the seal,
// hands the reporter and the nonce to abuse-report-admin's reply, which
// recomputes it: AnChat replies only to the account that sent the report.
const reporterCommitLabel = "anchat-report-reporter-v1"

// IsReporterNonce: 64 lower-case hex characters.
func IsReporterNonce(s string) bool { return len(s) == 64 && allIn(s, isHexLower) }

// ReporterCommit is hex(SHA-256(RequestKey(label, nonce, account))).
func ReporterCommit(nonce, userID string) string {
	sum := sha256.Sum256([]byte(RequestKey(reporterCommitLabel, nonce, userID)))
	return hex.EncodeToString(sum[:])
}

// ReportReviewersSQL: the accounts named to review reports.
const ReportReviewersSQL = `SELECT user_id FROM report_reviewers ORDER BY created_at, user_id`

// WakeReportReviewers wakes every reviewer's devices with a `reports_pending`
// wake ({v, type, t}: nothing of any report). Best effort and said: a wake
// that does not go is a wake, never the report, and the reminder wakes again.
// `who` names the caller in the log. Answers how many devices were woken.
func WakeReportReviewers(who string) (int, error) {
	var rows []struct {
		UserID string `json:"user_id"`
	}
	if err := DBQueryV2(ReportReviewersSQL, nil, &rows); err != nil {
		return 0, fmt.Errorf("reviewers read: %w", err)
	}
	woken := 0
	var firstErr error
	for _, r := range rows {
		out, err := SendAccountWake(who, r.UserID, "", Wake{Type: WakeReportsPending}, WakeOpts{})
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		woken += out.Devices
	}
	if len(rows) > 0 && woken == 0 && firstErr != nil {
		return 0, firstErr
	}
	return woken, nil
}
