/**
 * markNoticesSeen — the user has looked at the notices (across the account's
 * devices).
 *
 * What is seen is the account's `notices-seen` record (`accountRecord.ts`): the marks of
 * every device of the account, sealed to them, kept by a server that cannot open them, so
 * a notice seen on one device is seen on all of them, a device linked later included. The
 * record's id is an HMAC and its body a box: the server learns that the record changed,
 * never which notice was seen.
 *
 * ONE writer, one transaction: the marks of `notices` are added to the record
 * (`mergeNoticesSeen`, a union: a mark is never removed by a device that did not see the
 * notice; a mark leaves only by its own bound, a day after its notice ends, whatever became
 * of the notice — a withdrawn one included, since a mark one device dropped the union would
 * bring back from another); and `records.put` writes the cache, lays `notices_seen` (its
 * projection, which emits `notices_changed`) and queues `account-record.put`, all with the
 * act. A call that changes nothing writes and queues nothing. Returns whether it wrote.
 */

import type { LocalDb, Tx } from "@/infrastructure/db";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import {
  NOTICES_CLOSED_MAX,
  NOTICE_SEEN_KEPT_PAST_END_MS,
  canonicalJson,
  mergeNoticeMarks,
  mergeNoticesSeen,
  type NoticeMark,
  type NoticesClosedBody,
  type NoticesSeenBody,
} from "@/data/crypto/v2/accountRecord";

interface MarkNoticesSeenInput {
  /** The notices seen now: their keys and when each ends (`Notice.key`, `Notice.endsAt`). */
  notices: ReadonlyArray<{ key: string; endsAt: number }>;
}

interface MarkNoticesSeenDeps {
  db: Pick<LocalDb, "runInTransaction">;
  records: Pick<AccountRecords, "read" | "put">;
  now?: () => number;
}

export const NOTICES_SEEN_RECORD_KEY = "self";

export async function markNoticesSeen(
  input: MarkNoticesSeenInput,
  deps: MarkNoticesSeenDeps,
): Promise<boolean> {
  const nowMs = (deps.now ?? Date.now)();
  return deps.db.runInTransaction(tx => recordNoticesSeen(input, deps.records, nowMs, tx));
}

async function recordNoticesSeen(
  input: MarkNoticesSeenInput,
  records: Pick<AccountRecords, "read" | "put">,
  nowMs: number,
  tx: Tx,
): Promise<boolean> {
  const held = (await records.read(
    "notices-seen",
    NOTICES_SEEN_RECORD_KEY,
    tx,
  )) as NoticesSeenBody | null;
  for (const n of input.notices) {
    if (!Number.isSafeInteger(n.endsAt) || n.endsAt < 0) {
      throw new Error(`markNoticesSeen: notice ${n.key} has no end`);
    }
  }
  const next: NoticesSeenBody = {
    seen: mergeNoticesSeen(
      held?.seen ?? [],
      input.notices.map(n => ({ key: n.key, until: n.endsAt })),
      nowMs,
    ),
  };
  if (held ? canonicalJson(held) === canonicalJson(next) : next.seen.length === 0) return false;
  await records.put("notices-seen", NOTICES_SEEN_RECORD_KEY, next, tx);
  return true;
}

/**
 * The notices whose Chats banner was closed, or that were deleted, on any device of the account: the account's `notices-closed` record (`accountRecord.ts`), sealed to its
 * devices like `notices-seen`, the server learning only that it changed. `notices_dismissed`
 * and `notices_deleted` are its projection (`recordProjections.ts`, their only writer).
 *
 * ONE writer, one transaction (`closeNotices`): the marks are added to the record's list
 * (`mergeNoticeMarks`, a union: a close or a delete is never undone, by this device or by an older
 * copy of another's; a mark leaves only a day after its notice ended); `records.put` writes the
 * cache, lays both tables (which emits `notices_changed`) and queues `account-record.put`, with
 * the act. A call that adds nothing writes and queues nothing (marks past their bound are pruned
 * by the next write that adds one, never by a write of their own). More than
 * `NOTICES_CLOSED_MAX` live marks in a list is refused by name (`NoticesClosedFullError`),
 * never truncated: a mark dropped to make room would bring its notice back.
 */
export const NOTICES_CLOSED_RECORD_KEY = "self";

/** A close or a delete that would hold more than `NOTICES_CLOSED_MAX` live marks: nothing was written. */
export class NoticesClosedFullError extends Error {
  readonly code = "NOTICES_CLOSED_FULL";
  readonly max = NOTICES_CLOSED_MAX;
  constructor(
    readonly list: "deleted" | "dismissed",
    readonly marks: number,
  ) {
    super(`notices_closed_full: ${marks} ${list} marks, past ${NOTICES_CLOSED_MAX}`);
    this.name = "NoticesClosedFullError";
  }
}

type Ended = ReadonlyArray<{ key: string; endsAt: number }>;

interface CloseNoticesDeps {
  db: Pick<LocalDb, "runInTransaction">;
  records: Pick<AccountRecords, "read" | "put">;
  now?: () => number;
}

async function closeNotices(
  input: { deleted?: Ended; dismissed?: Ended },
  deps: CloseNoticesDeps,
): Promise<boolean> {
  const nowMs = (deps.now ?? Date.now)();
  for (const n of [...(input.deleted ?? []), ...(input.dismissed ?? [])]) {
    if (!Number.isSafeInteger(n.endsAt) || n.endsAt < 0) {
      throw new Error(`closeNotices: notice ${n.key} has no end`);
    }
  }
  return deps.db.runInTransaction(async tx => {
    const held = (await deps.records.read(
      "notices-closed",
      NOTICES_CLOSED_RECORD_KEY,
      tx,
    )) as NoticesClosedBody | null;
    // Whether the act adds anything: a live mark the record does not hold, or holds with an
    // earlier end. Judged BEFORE the prune: an act that adds nothing writes nothing, even when
    // the record holds marks past their bound (they leave with the next write that adds one).
    // MUTATION (compared after the prune): a tap on a page of ended notices puts a record.
    const adds = (["deleted", "dismissed"] as const).some(which =>
      (input[which] ?? []).some(n => {
        if (n.endsAt + NOTICE_SEEN_KEPT_PAST_END_MS < nowMs) return false;
        const had = held?.[which].find(m => m.key === n.key);
        return had === undefined || had.until < n.endsAt;
      }),
    );
    if (!adds) return false;
    const list = (which: "deleted" | "dismissed"): NoticeMark[] => {
      const added = (input[which] ?? []).map(n => ({ key: n.key, until: n.endsAt }));
      const all = mergeNoticeMarks(held?.[which] ?? [], added, nowMs, Number.MAX_SAFE_INTEGER);
      if (all.length > NOTICES_CLOSED_MAX) throw new NoticesClosedFullError(which, all.length);
      return all;
    };
    const next: NoticesClosedBody = { deleted: list("deleted"), dismissed: list("dismissed") };
    await deps.records.put("notices-closed", NOTICES_CLOSED_RECORD_KEY, next, tx);
    return true;
  });
}

/**
 * dismissNoticeBanners — the user closed the notice banners on Chats (on every device of the account). The banners shown now are added to the
 * record's `dismissed` list; a banner is drawn again only for a notice outside it (a renewed or
 * new trial, a new notice id: a new key). It does not touch the seen set: the notice stays in the
 * Notices list, unread or read as before. Returns whether it wrote.
 */
export async function dismissNoticeBanners(
  input: { notices: Ended },
  deps: CloseNoticesDeps,
): Promise<boolean> {
  return closeNotices({ dismissed: input.notices }, deps);
}

/**
 * deleteAllNotices — "Delete all" on the Notices page (on every device of the
 * account). Every notice listed now is added to the record's `deleted` list in
 * ONE put, and the list, the Chats banner and the plus button's badge redraw without them on
 * every device. The notices themselves are not removed (a snapshot states AnChat's again); their
 * keys are what is left out (`notDeletedNoticesOf`). Past `NOTICES_CLOSED_MAX` live deletes it
 * refuses by name (`NoticesClosedFullError`). Returns whether it wrote.
 */
export async function deleteAllNotices(
  input: { notices: Ended },
  deps: CloseNoticesDeps,
): Promise<boolean> {
  return closeNotices({ deleted: input.notices }, deps);
}
