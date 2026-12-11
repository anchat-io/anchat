/**
 * An excursion the app itself starts to get a result back: a system picker (photos, videos,
 * documents), the camera, the share sheet, a permission prompt.
 *
 * On Android each of them takes the app to the background (another activity is in front), and
 * the history vault closes there (`historyDrain.ts`): the chat came back from a photo picker
 * drawn as skeletons while it opened again. Such an excursion keeps an already-open vault open
 * (`historyBackgroundHold.ts`) until the user is back, so nothing closes and no text is dropped.
 * It never opens one.
 *
 * A LAUNCH into another app (a link in the browser, the system settings, the legal pages) is no
 * such excursion: nothing comes back from it, the user may stay there, and the vault closes at
 * once as at any leave; the return reads the key again.
 *
 * Bounded, never forgotten:
 *  - the app's return (`active`) ends it;
 *  - one that never left the foreground ends after `EXCURSION_LEAVE_GRACE_MS` (an iPhone's
 *    pickers and sheets leave the app in front or inactive, and change nothing);
 *  - behind, it is held only in background time the OS grants (the app is then neither
 *    suspended nor frozen), task after task, for at most `EXCURSION_MAX_MS`; time refused or
 *    over (iOS's deadline less a margin, its expiry report) ends it, and the vault closes as the
 *    background rule says;
 *  - the screen going off, a screensaver and a device lock close the vault at once whatever is
 *    held.
 *
 * THE APP'S STANDING. Such an excursion is not the user leaving: the app is still where the user
 * is working, and what a leave and a return do (the presence going offline, a reconnect and a
 * full sync, the push topics, the wallet's reads, the mailbox) must not run for a photo picked.
 * So the work of "the user left / the user is back" follows the standing (`onAppStanding`), not
 * the raw `AppState`: `front`, or `away` once the app is behind with no held excursion. An
 * excursion held in OS-granted time is still `front`; when it ends behind (its bound, the time
 * refused or over, the screen off, a lock) the `leave` it withheld happens then, once. The App
 * Lock, the calls, the keyboard, the vault and the outbox's background time keep the raw edges.
 */

import { AppState } from "react-native";
import type * as BackgroundTask from "anchat-background-task";

import { logger } from "@/infrastructure/logger";
import { holdHistoryOpen } from "@/infrastructure/db/historyBackgroundHold";

/**
 * The OS's background time, loaded at the first excursion: the callers that mark one (the
 * permission backends, the settings openers) do not load the native module with them.
 */
function backgroundTask(): typeof BackgroundTask {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("anchat-background-task") as typeof BackgroundTask;
}

/** The longest an excursion holds the vault open behind. */
export const EXCURSION_MAX_MS = 2 * 60 * 1000;
/** An excursion that has not taken the app out of the foreground by then is over. */
export const EXCURSION_LEAVE_GRACE_MS = 5_000;
/** One OS task's share of the excursion (Android's background-time service ends a task at 30 s). */
export const EXCURSION_TASK_MS = 25_000;
/** How long before iOS's deadline the excursion lets the vault go. */
const EXPIRY_MARGIN_MS = 3_000;

export type ExcursionKind =
  "picker" | "camera" | "share" | "permission" | "browser" | "settings" | "document";

/** The hand-offs that come back with a result: only these hold the vault. */
const HELD_KINDS: ReadonlySet<ExcursionKind> = new Set([
  "picker",
  "camera",
  "document",
  "permission",
  "share",
]);

interface Excursion {
  kind: ExcursionKind;
  startedAt: number;
  release: () => void;
  taskId: string | null;
  /** A renewal is being asked for: never two chains of tasks. */
  starting: boolean;
  timers: Set<ReturnType<typeof setTimeout>>;
  offAppState: () => void;
  offExpired: () => void;
}

let current: Excursion | null = null;

/** Whether an excursion the app started is under way. */
export function inAppExcursion(): boolean {
  return current !== null;
}

/** Where the user is: with the app (`front`), or gone from it (`away`). */
export type AppStanding = "front" | "away";
/** The standing's edges: `leave` (front to away) and `return` (away to front). */
export type AppStandingEdge = "leave" | "return";

const standingListeners = new Set<(edge: AppStandingEdge) => void>();
let lastStanding: AppStanding | null = null;
let offStandingAppState: (() => void) | null = null;

/**
 * The standing now: away only behind with no excursion held. `inactive` (an iPhone's sheet, the
 * control centre, the Face ID prompt) leaves the app in front.
 * MUTATION: derived from the raw `AppState` alone — a photo picked is a leave and a return.
 */
export function appStanding(): AppStanding {
  return AppState.currentState === "background" && current === null ? "away" : "front";
}

/** The standing may have moved: its listeners hear the edge, once. */
function standingMoved(): void {
  if (lastStanding === null) return;
  const now = appStanding();
  if (now === lastStanding) return;
  lastStanding = now;
  const edge: AppStandingEdge = now === "away" ? "leave" : "return";
  logger.info("app.standing", { edge });
  for (const listener of [...standingListeners]) listener(edge);
}

/**
 * Hear the user leave the app and come back (`AppStandingEdge`), for the work that belongs to
 * those moments. Returns the unsubscribe. The raw `AppState` is heard only while someone listens.
 */
export function onAppStanding(listener: (edge: AppStandingEdge) => void): () => void {
  standingListeners.add(listener);
  if (offStandingAppState === null) {
    lastStanding = appStanding();
    const sub = AppState.addEventListener("change", () => standingMoved());
    offStandingAppState = () => sub.remove();
  }
  return () => {
    if (!standingListeners.delete(listener) || standingListeners.size > 0) return;
    offStandingAppState?.();
    offStandingAppState = null;
    lastStanding = null;
  };
}

/**
 * The app is about to hand the screen to the system (`kind`): hold the history vault open until
 * the user is back. Call it right before the hand-off. One at a time: a second one while the
 * first runs is the same excursion.
 */
export function beginAppExcursion(kind: ExcursionKind): boolean {
  // A launch into another app holds nothing: the vault closes at the leave.
  // MUTATION: launch kinds held — a link left open in the browser keeps the key in memory.
  if (!HELD_KINDS.has(kind)) return false;
  if (current) return false;
  // Only from the foreground: a hand-off made while the app is behind (answered from a
  // notification) is no excursion of the app's, and holds nothing.
  if (AppState.currentState !== "active") return false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const sub = AppState.addEventListener("change", state => {
    if (state === "active") endAppExcursion("returned");
    else if (state === "background" && excursion.taskId === null && !excursion.starting) {
      void holdTime(excursion);
    }
  });
  const excursion: Excursion = {
    kind,
    startedAt: Date.now(),
    release: holdHistoryOpen(`excursion:${kind}`),
    taskId: null,
    starting: false,
    timers,
    offAppState: () => sub.remove(),
    // Heard once the excursion holds OS time (`holdTime`).
    offExpired: () => undefined,
  };
  current = excursion;
  // Past the grace, only an excursion behind with OS time held goes on.
  after(excursion, EXCURSION_LEAVE_GRACE_MS, () => {
    if (AppState.currentState !== "background" || excursion.taskId === null) {
      endAppExcursion("not_left");
    }
  });
  logger.info("excursion.begin", { kind });
  return true;
}

/** The excursion is over (the app is back, or its bound is reached): the vault is let go. */
export function endAppExcursion(reason: string): void {
  const excursion = current;
  if (!excursion) return;
  current = null;
  for (const timer of excursion.timers) clearTimeout(timer);
  excursion.offAppState();
  excursion.offExpired();
  if (excursion.taskId) backgroundTask().endBackgroundTime(excursion.taskId);
  excursion.release();
  logger.info("excursion.end", {
    kind: excursion.kind,
    reason,
    ms: Date.now() - excursion.startedAt,
  });
  // Ended behind (its bound, the time refused or over, the screen off, a lock): the leave it
  // withheld happens now. Ended in front: the user never left.
  // MUTATION: no leave at the end — a picker left open behind never says the user went.
  standingMoved();
}

function after(excursion: Excursion, ms: number, run: () => void): void {
  const timer = setTimeout(() => {
    excursion.timers.delete(timer);
    if (current === excursion) run();
  }, ms);
  excursion.timers.add(timer);
}

/**
 * Behind: background time from the OS, task after task (each begun before the last one is
 * given back), up to `EXCURSION_MAX_MS` in all. No time, no hold.
 */
async function holdTime(excursion: Excursion): Promise<void> {
  if (excursion.starting) return;
  excursion.starting = true;
  const { backgroundSecondsRemaining, beginBackgroundTime, endBackgroundTime } = backgroundTask();
  let id: string | null = null;
  try {
    id = await beginBackgroundTime("app-excursion");
  } catch {
    id = null;
  } finally {
    excursion.starting = false;
  }
  if (current !== excursion) {
    if (id) endBackgroundTime(id);
    return;
  }
  if (!id) {
    endAppExcursion("no_background_time");
    return;
  }
  const previous = excursion.taskId;
  if (previous === null) {
    excursion.offExpired = backgroundTask().onBackgroundTimeExpired(expired => {
      if (current === excursion && excursion.taskId === expired) endAppExcursion("expired");
    });
  }
  excursion.taskId = id;
  if (previous) endBackgroundTime(previous);
  let windowMs = Math.min(EXCURSION_TASK_MS, EXCURSION_MAX_MS - (Date.now() - excursion.startedAt));
  const seconds = await backgroundSecondsRemaining();
  if (typeof seconds === "number") {
    windowMs = Math.min(windowMs, seconds * 1000 - EXPIRY_MARGIN_MS);
  }
  if (current !== excursion) return;
  if (windowMs <= 0) {
    endAppExcursion("time_over");
    return;
  }
  after(excursion, windowMs, () => {
    if (Date.now() - excursion.startedAt >= EXCURSION_MAX_MS - 1) endAppExcursion("max");
    else void holdTime(excursion);
  });
}

/**
 * Hand the screen to the system for `kind` (a picker, a sheet, a viewer, a permission prompt):
 * the excursion is marked first, and ends when the hand-off fails, or answers with the app still
 * in front (it never left, or is already back). Only the excursion this hand-off began is ended.
 */
export async function runAppHandOff<T>(
  kind: ExcursionKind,
  handOff: () => Promise<T>,
  opts: { launch?: boolean } = {},
): Promise<T> {
  // Only the excursion this hand-off began is its to end: one made while another runs is
  // that other's, which ends by its own answer, the return or its bound.
  // MUTATION: whatever is current ended — a prompt answered at once ends a picker's excursion.
  const own = beginAppExcursion(kind) ? current : null;
  let result: T;
  try {
    result = await handOff();
  } catch (err) {
    if (own && current === own) endAppExcursion("hand_off_failed");
    throw err;
  }
  // A launch (a link opened in another app) answers before the app has left: its return, or
  // its grace, ends it. Anything else answers when the user is back.
  if (own && current === own && !opts.launch && AppState.currentState === "active") {
    endAppExcursion("returned");
  }
  return result;
}
