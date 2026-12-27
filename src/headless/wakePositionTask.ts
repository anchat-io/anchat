/**
 * The Android half of an account wake about an item (`PositionWake`,
 * `AnchatWakePositionTaskService`, the headless task `AnchatWakePosition`).
 *
 * The wake names its item's position `p` on the account's own feed, never the item. The native
 * dispatch cannot read a position (it holds no session), so it hands the wake here; this reads the
 * event at the position (`wakePosition.ts`, `sync.deltas` on the account's session), merges the
 * ids into the wake and hands it back to the native composer (`postNtfyResolvedWake`), which
 * composes it as before: the directory's names, the mute, the tap route; a `badge.sync` takes that
 * chat's notifications down.
 *
 * On whichever stack there is, as the deposit task chooses (`runHeadlessMailboxPull`): the app's
 * own live stack when it serves this account (its connection proved first: behind, React Native
 * stopped its timers), or one built for the run the way a cold start builds it and torn down. A
 * wake whose item could not be read (no stack, a read that failed, nothing at the position) is
 * handed back as it came: the composer says the generic wording. A message is never dropped for
 * want of its name. Every way out is one named outcome, logged once as `wake.position`; never an
 * id in it.
 *
 * A `message.new` catches the feed up (`catchUpFeed`): FCM keeps one pending
 * wake per type for a phone it cannot reach, so the wake may stand for several messages. The
 * account's feed is read from the newest position this phone told (`feedToldThrough`, a sealed
 * record of the phone in anchat-ntfy) to the wake's, every message there is handed to the composer at
 * once (`postNtfyFeedWakes`: each judged and keyed by its position, at most
 * CATCH_UP_POSTED_MAX (5), the rest one summary), and the told position moves to the wake's. A wake at or under the told position was
 * told already (`told_before`): nothing is posted again. One account's catch-ups run one at a time.
 */

import { logger } from "@/infrastructure/logger";
import {
  CATCH_UP_POSTED_MAX,
  catchUpFeed,
  mergedWake,
  resolveWakePosition,
  wakePositionOf,
  type WakeItem,
  type WakePositionReader,
} from "@/infrastructure/notify/wakePosition";
import { securityAlertDeviceOf } from "@/infrastructure/notify/securityAlertDevice";

/** Android's 60 s headless budget, minus the stack's 10 s shutdown and 5 s of JS start. */
export const HEADLESS_POSITION_BUDGET_MS = 45_000;

export type WakePositionOutcome =
  /** Read on the app's live stack, or on one built for the run: the item's ids posted. */
  | "resolved"
  /** The topic holds nothing at the position (pruned, never): posted with the generic wording. */
  | "absent"
  /** The event there is not one a notification takes ids from: posted generic. */
  | "other"
  /** The wake names no position this build reads: posted as it came. */
  | "no_position"
  /** A `message.new` at or under the position this phone told already: nothing posted again. */
  | "told_before"
  /** No stack to read on (the app's is another account's or being built; no stored session; the
   *  device does not serve; its session did not bind in time): posted generic. */
  | "no_stack"
  /** The read failed or did not settle in the budget: posted generic. */
  | "unread"
  /** The post itself failed (the native composer threw). */
  | "failed"
  /**
   * The security alert about the device this phone is approving by its own link: the owner is on the link screen doing it, so nothing is posted. Matched
   * on the device id read at the position, since the wake names none; a read
   * that answered no device (any outcome above but `resolved`) is posted.
   */
  | "own_link_join";

export interface WakePositionReport {
  outcome: WakePositionOutcome;
  type: string | null;
  detail: string | null;
  /** A `message.new`'s catch-up, by count (never an id); null for any other wake. */
  caughtUp: {
    given: number;
    posted: number;
    summarized: number;
    held: number;
    own: number;
    off: number;
    /** Already read by this account (another of its devices included): not posted again. */
    read: number;
    other: number;
    clipped: boolean;
  } | null;
}

export interface WakePositionDeps {
  /**
   * Runs `work` on a stack that reads `userId`'s own topics (the app's live one, or one built for
   * the run and torn down after it), within `budgetMs`; or says why there is none.
   */
  withStack: <T>(
    userId: string,
    budgetMs: number,
    work: (reader: WakePositionReader) => Promise<T>,
  ) => Promise<{ ran: true; value: T } | { ran: false; absent: string }>;
  /** Hand the wake (merged or as it came) to the native composer. */
  post: (userId: string, wake: Record<string, unknown>) => Promise<void>;
  /**
   * Whether `deviceId`, READ at a security alert's position (`securityAlertDeviceOf`), is the
   * device this phone's link approves (`isOwnLinkJoinAlert`). Never asked with an id the wake
   * itself carries.
   */
  isOwnLinkJoin: (deviceId: string) => boolean;
  /**
   * The native side owes the alert at `p` until told (`SecurityAlertOwed`): this one is the
   * own link's join, not posted (`dropNtfyOwnLinkAlert`).
   */
  dropOwnLinkAlert: (userId: string, p: number) => Promise<void>;
  /** Hand a `message.new`'s caught-up wakes to the native composer (`postNtfyFeedWakes`). */
  postFeed: (
    userId: string,
    wakes: Record<string, unknown>[],
    max: number,
  ) => Promise<{ posted: number; summarized: number; held: number }>;
  /** The newest feed position this phone told for the account; null when none was recorded. */
  toldThrough: (userId: string) => Promise<number | null>;
  /** Moves it forward to `seq` (never back). */
  advanceToldThrough: (userId: string, seq: number) => Promise<void>;
  now: () => number;
  budgetMs: number;
}

/** The task's data, as the native service starts it: the account and the wake's JSON. */
export interface WakePositionTarget {
  userId: string;
  wake: string;
}

function within<T>(work: Promise<T>, budgetMs: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<"timeout">(resolve => {
    timer = setTimeout(() => resolve("timeout"), budgetMs);
  });
  return Promise.race([work, bound]).finally(() => clearTimeout(timer));
}

/** One account's catch-ups, one at a time: two wakes read and move one told position. */
const feedTurns = new Map<string, Promise<unknown>>();

function inTurn<T>(userId: string, work: () => Promise<T>): Promise<T> {
  const before = feedTurns.get(userId) ?? Promise.resolve();
  const run = before.then(work, work);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  feedTurns.set(userId, settled);
  void settled.then(() => {
    if (feedTurns.get(userId) === settled) feedTurns.delete(userId);
  });
  return run;
}

export async function runHeadlessWakePosition(
  target: WakePositionTarget,
  deps?: WakePositionDeps,
): Promise<WakePositionReport> {
  // Built by the native side from the wake it received: one that does not parse is its bug.
  const wake = JSON.parse(target.wake) as Record<string, unknown>;
  const real = deps ?? (await import("./wakePositionTaskDeps")).wakePositionTaskDeps();
  const position = wakePositionOf(wake);
  if (position?.type === "message.new") {
    return inTurn(target.userId, () => runFeedCatchUp(target.userId, wake, position.p, real));
  }
  return runOne(target.userId, wake, real);
}

function report(
  outcome: WakePositionOutcome,
  type: string | null,
  detail: string | null,
  caughtUp: WakePositionReport["caughtUp"],
): WakePositionReport {
  const fields = { outcome, type, detail, ...(caughtUp ? { caughtUp } : {}) };
  if (outcome === "resolved" || outcome === "own_link_join") logger.info("wake.position", fields);
  else logger.warn("wake.position", fields);
  return { outcome, type, detail, caughtUp };
}

/** Every wake but a `message.new`: its one item read at its position and posted. */
async function runOne(
  userId: string,
  wake: Record<string, unknown>,
  real: WakePositionDeps,
): Promise<WakePositionReport> {
  const type = typeof wake.type === "string" ? wake.type : null;
  const startedAt = real.now();
  const remaining = () => Math.max(0, real.budgetMs - (real.now() - startedAt));

  let outcome: WakePositionOutcome;
  let detail: string | null = null;
  let item: WakeItem | null = null;
  const position = wakePositionOf(wake);
  if (!position) {
    outcome = "no_position";
  } else {
    try {
      const ran = await real.withStack(userId, remaining(), reader =>
        within(resolveWakePosition(userId, position, reader), remaining()),
      );
      if (!ran.ran) {
        outcome = "no_stack";
        detail = ran.absent;
      } else if (ran.value === "timeout") {
        outcome = "unread";
        detail = "timeout";
      } else {
        item = ran.value;
        outcome = item.kind === "item" ? "resolved" : item.kind;
        if (item.kind === "other") detail = item.type;
      }
    } catch (err) {
      outcome = "unread";
      detail = err instanceof Error ? err.message : String(err);
    }
  }
  const resolved = item ? mergedWake(wake, item) : wake;
  // The device a security alert is about is the one READ at its position (the wake
  // names none); no read, nothing there, or no device in it is null, and posted.
  // MUTATION: matched on the merged wake's `deviceId` — a wake carrying one is believed unread.
  const alertDevice = securityAlertDeviceOf(wake, item);
  // MUTATION: the alert about this phone's own link posted — a banner over the link screen
  // the owner is on.
  if (position && alertDevice !== null && real.isOwnLinkJoin(alertDevice)) {
    try {
      await real.dropOwnLinkAlert(userId, position.p);
    } catch (err) {
      // Still owed natively: its deadline posts it (shown late, never lost).
      return report("failed", type, err instanceof Error ? err.message : String(err), null);
    }
    return report("own_link_join", type, null, null);
  }
  try {
    // MUTATION: nothing posted for a wake whose item was not read — a public group's message
    // the phone could not read the position of is never told.
    await real.post(userId, resolved);
  } catch (err) {
    outcome = "failed";
    detail = err instanceof Error ? err.message : String(err);
  }
  return report(outcome, type, detail, null);
}

/** A `message.new`: the feed caught up from the position told last to the wake's. */
async function runFeedCatchUp(
  userId: string,
  wake: Record<string, unknown>,
  p: number,
  real: WakePositionDeps,
): Promise<WakePositionReport> {
  const type = "message.new";
  const startedAt = real.now();
  const remaining = () => Math.max(0, real.budgetMs - (real.now() - startedAt));
  let told: number | null;
  try {
    told = await real.toldThrough(userId);
  } catch (err) {
    // The record cannot be read: the wake alone, as it was before any catch-up (a gap is not
    // told, a told message is not told twice), said by name.
    logger.error("wake.position_told_unreadable", err, {});
    told = p - 1;
  }
  // MUTATION: a told wake posted again — a redelivered wake rings twice.
  if (told !== null && told >= p) return report("told_before", type, null, null);

  let outcome: WakePositionOutcome;
  let detail: string | null = null;
  let wakes: Record<string, unknown>[] = [{ ...wake }];
  let counts: Omit<
    NonNullable<WakePositionReport["caughtUp"]>,
    "posted" | "summarized" | "held"
  > = {
    given: 1,
    own: 0,
    off: 0,
    read: 0,
    other: 0,
    clipped: false,
  };
  let read = false;
  try {
    const ran = await real.withStack(userId, remaining(), reader =>
      within(catchUpFeed(userId, wake, p, told, reader), remaining()),
    );
    if (!ran.ran) {
      outcome = "no_stack";
      detail = ran.absent;
    } else if (ran.value === "timeout") {
      outcome = "unread";
      detail = "timeout";
    } else {
      read = true;
      const caught = ran.value;
      wakes = caught.wakes;
      counts = { given: wakes.length, ...caught.skipped, clipped: caught.clipped };
      outcome = caught.item.kind === "item" ? "resolved" : caught.item.kind;
      if (caught.item.kind === "other") detail = caught.item.type;
    }
  } catch (err) {
    outcome = "unread";
    detail = err instanceof Error ? err.message : String(err);
  }
  let posted = { posted: 0, summarized: 0, held: 0 };
  try {
    // A wake not read goes as it came, keyed by its position: the generic wording now, replaced
    // in place by its named notification when a later wake catches the feed up over it.
    // MUTATION: nothing posted for a wake whose feed was not read — the message is never told.
    posted = await real.postFeed(userId, wakes, CATCH_UP_POSTED_MAX);
    // Moved only past what was READ: an unread wake's position is caught up by the next one.
    // MUTATION: moved after a failed read — the gap below this wake is never told.
    if (read) await real.advanceToldThrough(userId, p);
  } catch (err) {
    outcome = "failed";
    detail = err instanceof Error ? err.message : String(err);
  }
  return report(outcome, type, detail, { ...counts, ...posted });
}
