/**
 * SyncEngine apply handlers for AnChat's notices to this account.
 *
 * Event coverage (topic: user/<uid>/account, the account's own topic, which
 * only the server writes to — no client op reaches it, so a notice laid in here
 * came from the admin-only function system-notice-admin):
 *
 *   system_notice.published, system_notice.withdrawn:
 *     the whole notice (`oh.SystemNoticeColumns`): notice_id, user_id, title,
 *     body, action (null or a place in the app), published_at, expires_at,
 *     withdrawn_at (null until withdrawn); epoch ms
 *
 * Both go through the one order-free writer (`applySystemNotice`) and emit
 * `notices_changed`, so the plus button's badge and the Notices page redraw.
 */

import { applySystemNotice, systemNoticeOf } from "@/data/repositories/SystemNoticeRepository";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";

export interface SystemNoticeApplyDeps {
  /** This device's account. */
  selfUserId: () => string | null;
}

export const applySystemNoticeEvent =
  (
    type: "system_notice.published" | "system_notice.withdrawn",
    deps: SystemNoticeApplyDeps,
  ): ApplyHandler =>
  async (data, tx) => {
    const notice = systemNoticeOf(data, type);
    // Only this account's topic carries its notices: another account's is the
    // server's bug, said, never laid into this account's list.
    // MUTATION: the check dropped — another account's notice is shown here.
    if (notice.user_id !== deps.selfUserId()) {
      throw new Error(`${type}: a notice of another account`);
    }
    await applySystemNotice(tx, notice, Date.now());
    tx.emit("notices_changed");
  };

export function registerSystemNoticeApplyHandlers(
  engine: SyncEngine,
  deps: SystemNoticeApplyDeps,
): void {
  engine.registerHandler(
    "system_notice.published",
    applySystemNoticeEvent("system_notice.published", deps),
  );
  engine.registerHandler(
    "system_notice.withdrawn",
    applySystemNoticeEvent("system_notice.withdrawn", deps),
  );
}
