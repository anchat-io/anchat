/**
 * useNotices — the account's notices and which of them are unread.
 *
 * The notices are derived from the subscription (`noticesOf`) and AnChat's own
 * notices to the account (`system_notices`, 0313: `systemNoticesOf`);
 * the other stored facts are the seen set (`notices_seen`, migration 0178: the
 * projection of the account's `notices-seen` record, so a notice seen on one
 * device is seen on all of them) and
 * the keys the Chats banner was closed over (`notices_dismissed`, 0182) and the
 * keys the account deleted (`notices_deleted`, 0326), which every answer here
 * leaves out: both the projection of the account's `notices-closed` record, so a
 * close or a delete on one device is one on all of them. All are
 * read from the local DB and refreshed on `notices_changed` (and on
 * `account_records_listed`). Nothing here touches the network.
 *
 * Nothing is judged before a whole listing of the account's records committed
 * on this device (`account_records_listed`, migration 0328): before it, a device
 * added to the account has not read its siblings' marks, and an empty set is not
 * "nothing seen" nor "nothing deleted". Until then NO notice is listed (a notice
 * deleted on another device never flashes here) and `resolved` is false: no
 * badge, no banner, no unread dot, and the page records nothing.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useInfra } from "./useInfraReactivity";
import { useSubscription } from "@/features/subscription/hooks/useSubscription";
import {
  bannerKindNoticesOf,
  notDeletedNoticesOf,
  noticesOf,
  unreadCountOf,
  type Notice,
} from "@/features/notices/notices";
import { systemNoticesOf } from "@/features/notices/systemNotices";
import { noticesForThisBuildOf } from "@/features/notices/updateOffer";
import { thisBuild } from "@/features/notices/thisBuild";
import { ACCOUNT_RECORDS_LISTED } from "@/infrastructure/records/AccountRecordSync";
import type { SystemNoticeRow } from "@/data/repositories/SystemNoticeRepository";
import { logger } from "@/infrastructure/logger";
import {
  deleteAllNotices,
  dismissNoticeBanners,
  markNoticesSeen,
} from "@/core/use-cases/notices/markNoticesSeen";

interface UseNoticesReturn {
  /** The notices listed: derived and AnChat's, without the ones the account deleted. */
  notices: Notice[];
  /** The notices whose key is not in the seen set: the plus button's badge. */
  unread: number;
  seenKeys: ReadonlySet<string>;
  /** The notices the Chats banner was closed over (`notices_dismissed`). */
  dismissedKeys: ReadonlySet<string>;
  /**
   * The subscription AND the seen and dismissed sets have all been read. Before it the list is
   * empty and "empty" must not be taken for "none": the page records the seen
   * set only once this is true.
   */
  resolved: boolean;
  /**
   * The last read of the seen set failed. `resolved` stays false then, so the
   * badge is off because the read failed (and logged), never by accident.
   */
  error: Error | null;
  /** The user has seen the notices listed now: the seen set becomes exactly their keys. */
  markShownSeen: () => Promise<void>;
  /** The X on the Chats banner: every banner-kind notice listed is closed, on every device of the account. */
  dismissBanners: () => Promise<void>;
  /**
   * "Delete all" on the Notices page: every notice listed now is deleted, on every device of the
   * account. Refused by name past `NOTICES_CLOSED_MAX` (`NoticesClosedFullError`).
   */
  deleteAllListed: () => Promise<void>;
}

export function useNotices(userId: string): UseNoticesReturn {
  const infra = useInfra();
  const { subscription, state, daysUntilExpiry, tier, tierKnown } = useSubscription(
    userId || undefined,
  );
  const [seen, setSeen] = useState<{
    userId: string;
    keys: ReadonlySet<string>;
    dismissed: ReadonlySet<string>;
    deleted: ReadonlySet<string>;
    system: readonly SystemNoticeRow[];
    /** A whole listing of the account's records committed on this device. */
    listed: boolean;
  } | null>(null);

  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!userId || !infra) return;
    let cancelled = false;
    const load = async () => {
      try {
        const keys = await infra.noticesSeenRepo.listFresh(userId);
        const dismissed = await infra.noticesSeenRepo.listDismissedFresh(userId);
        const deleted = await infra.noticesSeenRepo.listDeletedFresh(userId);
        const system = await infra.systemNoticeRepo.listFresh(userId);
        const listed = await infra.noticesSeenRepo.recordsListedFresh();
        if (cancelled) return;
        setSeen({
          userId,
          keys: new Set(keys),
          dismissed: new Set(dismissed),
          deleted: new Set(deleted),
          system,
          listed,
        });
        setError(null);
      } catch (err) {
        if (cancelled) return;
        logger.error("[Notices] notices.seen_read_failed", { err });
        setError(err as Error);
      }
    };
    void load();
    const off = infra.emitter.on("notices_changed", () => void load());
    const offListed = infra.emitter.on(ACCOUNT_RECORDS_LISTED, () => void load());
    return () => {
      cancelled = true;
      off?.();
      offListed?.();
    };
  }, [userId, infra]);

  const systemRows = seen && seen.userId === userId ? seen.system : null;
  // The deleted keys count only once the account's records were listed whole here: before it an
  // empty set is not "nothing deleted".
  const deletedKeys = seen && seen.userId === userId && seen.listed ? seen.deleted : null;
  const notices = useMemo(() => {
    // Read at the moment the inputs change; daysUntilExpiry moves once a day,
    // which is also when the first-day rule can turn (noticesOf). A system
    // notice that expires while the app is open leaves at the next change.
    // The deleted keys are left out here, once: the list, the banner set and
    // the unread count are all read from this answer. Before the deleted set is
    // read, and the account's records listed, nothing is listed, so a deleted
    // notice never flashes back.
    if (!deletedKeys) return [];
    // A notice announcing a build this build already has is left out here too,
    // once, for the same three readers.
    const nowMs = Date.now();
    return notDeletedNoticesOf(
      noticesForThisBuildOf(
        [
          ...noticesOf({ subscription, state, daysUntilExpiry, tier, nowMs }),
          ...systemNoticesOf(systemRows ?? [], nowMs),
        ],
        thisBuild(),
      ),
      deletedKeys,
    );
  }, [subscription, state, daysUntilExpiry, tier, systemRows, deletedKeys]);
  const seenKeys = useMemo<ReadonlySet<string>>(
    () => (seen && seen.userId === userId ? seen.keys : new Set<string>()),
    [seen, userId],
  );
  const dismissedKeys = useMemo<ReadonlySet<string>>(
    () => (seen && seen.userId === userId ? seen.dismissed : new Set<string>()),
    [seen, userId],
  );
  const current = seen && seen.userId === userId ? seen : null;
  const resolved = !!userId && tierKnown && current !== null && current.listed;
  const unread = resolved ? unreadCountOf(notices, seenKeys) : 0;

  const markShownSeen = useCallback(async () => {
    if (!infra) return;
    await markNoticesSeen({ notices }, { db: infra.db, records: infra.accountRecords });
  }, [infra, notices]);

  const dismissBanners = useCallback(async () => {
    if (!infra) return;
    await dismissNoticeBanners(
      { notices: bannerKindNoticesOf(notices) },
      { db: infra.db, records: infra.accountRecords },
    );
  }, [infra, notices]);

  const deleteAllListed = useCallback(async () => {
    if (!infra) return;
    await deleteAllNotices({ notices }, { db: infra.db, records: infra.accountRecords });
  }, [infra, notices]);

  return {
    notices,
    unread,
    seenKeys,
    dismissedKeys,
    resolved,
    error,
    markShownSeen,
    dismissBanners,
    deleteAllListed,
  };
}
