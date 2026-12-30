/**
 * The account's start-up timeline: one `startup.mark` line per step, in the order they happen,
 * with the milliseconds since this JS context began (`performance.now()`), so a log from a
 * launch shows where its first seconds went. Names only: no id, no count of contacts or groups.
 *
 * Diagnostics: a mark that cannot be written is said and ignored (as `wakeMark`), never a
 * failure of the step it marks.
 */
import { logger } from "@/infrastructure/logger";

export type StartupMark =
  | "live"
  | "session_bound"
  | "admitted"
  | "relations_wired"
  | "records_listed"
  | "registered"
  | "pool_ready"
  | "first_page_pulled"
  | "first_page_committed"
  | "pull_at_tip"
  | "first_pull_ended"
  | "upkeep_released"
  | "glog_attached"
  | "glog_read_behind"
  | "glog_checked";

/**
 * The start-up measurement (`startup.mark`, `db.lane_summary`, `db.tx_held`'s statement time,
 * `plane.summary`) runs in development builds only: a release build does no work for it. Read
 * at each use, never kept, so a spec can take the release path.
 */
export function startupMeasuring(): boolean {
  return __DEV__;
}

export function startupMark(name: StartupMark): void {
  // `__DEV__` read here, not through `startupMeasuring()`: the bundler folds it, so a release
  // bundle holds no body for this function at all.
  // MUTATION: said in every build — a release build logs a line at every step of its start.
  if (__DEV__) {
    try {
      logger.info("startup.mark", { name, t_ms: Math.round(performance.now()) });
    } catch (err) {
      logger.warn("startup.mark_failed", {
        name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
