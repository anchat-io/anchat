// prune-abuse-reports — the reports' retention and the reviewers' reminder
// (`abuse_reports`, migration 0324). Hourly
// (serverless/triggers.json `cron:17 * * * *`).
//
// RETENTION (the owner's: 90 days after a report is closed, 180 at most while
// open). A due report's sealed file is deleted first (oh.DeleteStoredFile,
// immediate: a privacy delete, through the host's storage_file_delete), then its row; a file
// that will not go keeps its row for the next run, so no file outlives the row
// that names it. Bounded by its run (oramahost/prune.go): a storage call starts
// only if it ends before the run's end.
//
// THE REMINDER. A report open for more than 20 hours wakes every reviewer's
// devices again (`reports_pending`, nothing of any report), at most once in 6
// hours per report: the reports it reminds of are stamped (`reminded_at`)
// after the wake went, so a run that could not wake anyone wakes at the next.
//
// THE BUDGET'S ROWS. The reporters' budget (`report_budget`: an HMAC tag by
// the hour) is swept of every hour that left the day, each run.
//
// LOGGING: counts only.
package main

import (
	"errors"
	"fmt"

	oh "anchat/serverless/oramahost"
)

const (
	dayMs  = int64(24 * 60 * 60 * 1000)
	hourMs = int64(60 * 60 * 1000)
	// closedKeptMs / openKeptMs: the retention.
	closedKeptMs = 90 * dayMs
	openKeptMs   = 180 * dayMs
	// remindAfterMs: an open report this old reminds; remindEveryMs: not again before this.
	remindAfterMs = 20 * hourMs
	remindEveryMs = 6 * hourMs
	// pageSize: the due reports one read takes.
	pageSize = 50
)

const (
	dueSQL = `SELECT report_id, sealed_file_id FROM abuse_reports
		WHERE (status <> 'open' AND closed_at <= ?) OR (status = 'open' AND created_at <= ?)
		ORDER BY created_at, report_id LIMIT ?`
	deleteSQL   = `DELETE FROM abuse_reports WHERE report_id = ? AND sealed_file_id = ?`
	remindWhere = `status = 'open' AND created_at <= ? AND (reminded_at IS NULL OR reminded_at <= ?)`
	remindSQL   = `SELECT COUNT(*) AS n FROM abuse_reports WHERE ` + remindWhere
	remindedSQL = `UPDATE abuse_reports SET reminded_at = ? WHERE ` + remindWhere
)

type dueRow struct {
	ReportID string `json:"report_id"`
	FileID   string `json:"sealed_file_id"`
}

func main() {
	run := oh.StartPrune("prune-abuse-reports")
	now := oh.NowMillis()

	var due []dueRow
	if err := oh.DBQueryV2(dueSQL, []interface{}{now - closedKeptMs, now - openKeptMs, pageSize}, &due); err != nil {
		oh.AckDBError("prune-abuse-reports: step:due_read", err)
		return
	}
	deleted, kept := 0, 0
	for _, r := range due {
		if !run.StorageCallFits() {
			kept += len(due) - deleted - kept
			break
		}
		if err := oh.DeleteStoredFile(r.FileID, true); err != nil {
			if errors.Is(err, oh.ErrStorageCallsSpent) {
				// The invocation's storage calls are spent: the rest waits for the next run.
				kept += len(due) - deleted - kept
				break
			}
			oh.LogError(fmt.Sprintf("prune-abuse-reports: a report's file was not deleted (kept, retried next run): %v", err))
			kept++
			continue
		}
		if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(deleteSQL, r.ReportID, r.FileID)}); err != nil {
			oh.AckDBError("prune-abuse-reports: step:row_delete", err)
			return
		}
		deleted++
	}

	// The reporters' budget rows that left the day (oh.ReportBudgetSweepSQL): a
	// tag by the hour is kept no longer than it counts.
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(oh.ReportBudgetSweepSQL, oh.ReportBudgetFirstKept(now)-1)}); err != nil {
		oh.AckDBError("prune-abuse-reports: step:budget_sweep", err)
		return
	}

	reminded, woken, err := remind(now)
	if err != nil {
		oh.AckDBError("prune-abuse-reports: step:remind", err)
		return
	}
	oh.LogInfo(fmt.Sprintf("prune-abuse-reports: deleted=%d kept=%d reminded=%d woken=%d", deleted, kept, reminded, woken))
	oh.AckOk(map[string]interface{}{"deleted": deleted, "kept": kept, "reminded": reminded, "woken": woken})
}

// remind wakes the reviewers when an open report has waited past the mark and
// was not reminded of in the last hours, then stamps those reports. A wake
// that could not be sent stamps nothing (said in the log): the next run tries.
func remind(now int64) (reminded, woken int, err error) {
	args := []interface{}{now - remindAfterMs, now - remindEveryMs}
	var rows []struct {
		N int `json:"n"`
	}
	if err := oh.DBQueryV2(remindSQL, args, &rows); err != nil || len(rows) != 1 {
		if err == nil {
			err = fmt.Errorf("the count answered %d rows", len(rows))
		}
		return 0, 0, err
	}
	if rows[0].N == 0 {
		return 0, 0, nil
	}
	woken, werr := oh.WakeReportReviewers("prune-abuse-reports")
	if werr != nil {
		oh.LogError("prune-abuse-reports: reviewers not woken (retried next run): " + werr.Error())
		return 0, 0, nil
	}
	if _, err := oh.DBTransaction([]oh.DBOp{oh.Exec(remindedSQL, append([]interface{}{now}, args...)...)}); err != nil {
		return 0, woken, err
	}
	return rows[0].N, woken, nil
}
