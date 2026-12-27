/**
 * What an iPhone does with a silent (content-available) push, run by the
 * expo-notifications background task (`registerBackgroundNotificationTask.ts`).
 *
 * The server sends three wakes that show nothing and need the app's JavaScript
 * ("APNs silent leg"):
 *
 *  - `badge.sync`: a chat was read on another device of this account. The wake
 *    names the read's position `p` on the account's own feed, never the chat; the chat is read there (`wakePosition.ts`, on the app's live
 *    stack), its delivered notifications go (`dismissReadChatNotifications`, the
 *    remover the read-elsewhere path uses, matching the chat as `conversationId`
 *    or as `roomConversationId`) and the icon's number is counted again.
 *  - `deposit` with `background: true` (the QUIET wake, `MailboxWakeQuiet`): an
 *    own device's read receipt waits in the mailbox. ONE pull through the
 *    headless pull (`runHeadlessMailboxPull`, the Android task's), so the
 *    receipt is applied and `ownReadLanded.ts` takes the chat down. Never a
 *    second pull path.
 *  - `prekeys_low`: this device's one-time prekey pool ran low (the iOS
 *    half). The Android task's look (`runHeadlessPrekeyLook`), for the device the
 *    wake names.
 *  - `archive_wants`: a want for a public group's key waits that this account
 *    holds; the wake names nothing else. The account's wants-pending pass runs on the app's
 *    live stack (`answerPendingArchiveWants`), and the answers go before the result.
 *  - `ring.end`: a ring's end (the caller cancelled, or another device
 *    took the call). Its seal `r` is opened here with the account's ring keys, and the
 *    CallKit call ends only when it is the call the seal names, rung by the caller it
 *    names, or the seal is the account's own.
 *
 * WHY IT WAITS FOR THE APP'S STACK. iOS has no headless JavaScript: a silent
 * push that finds the app closed launches it in the background, React renders
 * and the app builds its own stack. The task may run before that stack is live,
 * and a run that found it "being built" would yield to it (`app_running`) and
 * hand the result back at once, after which iOS suspends the process before the
 * app's own connect has pulled. So the run first waits, within the budget, for
 * the app's stack to be live (or for the auth store to say no account is signed
 * in), and then acts through that stack only — the same live path the Android
 * tasks take beside a running app.
 *
 * Only for the account the wake's tag `t` names on this phone (`PushTopicKeeper.accountForTag`:
 * a deposit's, every wake's — no wake names an account), and only
 * when it is the account the app is live for: a phone holds several accounts, and the
 * notifications and the badge are the active one's.
 *
 * NOT OVER A STORE THAT IS NOT OPEN. The first thing a wake asks is the phone store's verdict
 * (`phoneStoreUsable`): a store that cannot be opened, or is not open yet past its bound (a
 * phone not unlocked since it started), ends the run there, with no data: nothing waited for,
 * read, written or registered, and no reader opens the store again against a key that is gone.
 *
 * Every way out is one named outcome, logged once as `wake.ios_background`, and
 * mapped to the result iOS is owed (`UIBackgroundFetchResult`).
 */

import { BackgroundNotificationTaskResult } from "expo-notifications";
import { logger } from "@/infrastructure/logger";
import { wakePositionOf, type WakeItem } from "@/infrastructure/notify/wakePosition";

/**
 * Apple gives a background remote notification 30 s of wall-clock time to call
 * its completion handler (`application(_:didReceiveRemoteNotification:
 * fetchCompletionHandler:)`), or the app is killed and later wakes are throttled.
 * Of that: up to 5 s go to starting the JS context on a cold launch (the figure
 * the Android budgets use, `HEADLESS_LOOK_BUDGET_MS`), and 5 s are kept for what
 * follows the work (counting the badge, handing the result back through
 * expo-task-manager). The work gets the 20 s left, from the moment the task runs.
 */
export const IOS_WAKE_BUDGET_MS = 20_000;

/**
 * The run as a whole, whatever a step does: past it the task answers `failed`
 * and lets the step finish on its own. Under the 30 s Apple allows, with the
 * 5 s of a cold JS start counted against it as above.
 */
export const IOS_WAKE_DEADLINE_MS = 25_000;

/**
 * What the task resolves to, as expo-notifications hands it to iOS: since 55 its
 * consumer (NotificationsBackgroundTaskConsumer `normalizeTaskResult`) compares the
 * value with Apple's `UIBackgroundFetchResult` raw values directly (newData 0,
 * noData 1, failed 2; anything else is noData), and the package exports them as
 * `BackgroundNotificationTaskResult`. Taken from there, never restated: 0.32's own
 * enum was 1/2/3, and on 57 those numbers told iOS that every wake that did its
 * work had failed (SDK 57 upgrade). ios-background-wake.test.ts holds
 * the three numbers to the installed library's enum and its Swift mapping.
 */
export const BACKGROUND_RESULT = {
  noData: BackgroundNotificationTaskResult.NoData,
  newData: BackgroundNotificationTaskResult.NewData,
  failed: BackgroundNotificationTaskResult.Failed,
} as const;
export type BackgroundResult = (typeof BACKGROUND_RESULT)[keyof typeof BACKGROUND_RESULT];

export type IosWakeOutcome =
  /** The task ran on a platform whose wakes are native (Android: the native push services). */
  | "not_ios"
  /** The phone store is not open (its verdict in `detail`): nothing of the wake is acted on. */
  | "store_unusable"
  /** expo-task-manager handed the task an error instead of a payload. */
  | "task_error"
  /** No `type` at the payload's top level. */
  | "no_wake"
  /** A wake whose tag `t` names no account on this phone (`push.tag_unknown`). */
  | "tag_unknown"
  /** A wake type this task does not act on (an alert push seen in the foreground, a new type). */
  | "unhandled_type"
  /** A `deposit` without `background`: an alert push, the extension's and the app's own pull's. */
  | "deposit_alert"
  /** `badge.sync` names no read (no position). */
  | "badge_sync_unnamed"
  /** `badge.sync`: the read's chat could not be read at its position (said in `detail`). */
  | "badge_sync_unread"
  /** `prekeys_low` names no device. */
  | "prekeys_low_unnamed"
  /** `ring.end` carries no seal. */
  | "ring_end_unsealed"
  /** ring.end: the seal was opened and judged (its own outcome is in `detail`). */
  | "ring_ended"
  /** The auth store says no account is signed in on this phone. */
  | "no_active_account"
  /** The app's stack was not live within the budget. */
  | "app_not_live"
  /** The app is live for another account than the wake names. */
  | "other_account"
  /** badge.sync: that chat's notifications taken down and the badge counted again. */
  | "dismissed"
  /** The quiet deposit: the pull ran (its own outcome is in `detail`). */
  | "pulled"
  /** prekeys_low: the look ran (its own outcome is in `detail`). */
  | "looked"
  /** archive_wants: the wants-pending pass ran (its own outcome is in `detail`). */
  | "wants_answered"
  /** The run passed `IOS_WAKE_DEADLINE_MS`. */
  | "deadline"
  | "failed";

export interface IosWakeReport {
  outcome: IosWakeOutcome;
  type: string | null;
  detail: string | null;
  result: BackgroundResult;
}

/** Where the app stands once the wait for its stack ended. */
export type AppSettled =
  { kind: "live"; userId: string } | { kind: "signed_out"; why: string } | { kind: "deadline" };

export interface IosWakeDeps {
  platform: string;
  /**
   * The phone store's verdict once it settled, or as it stands past its bound
   * (`phoneStoreUsable`): `open`, or why it is not.
   */
  storeVerdict: () => Promise<"open" | "opening" | "waits" | "refused">;
  /** Resolve when the app's stack is live, the auth store holds no account, or `budgetMs` passes. */
  settleApp: (budgetMs: number) => Promise<AppSettled>;
  /** The delivered notifications of the chat (as `conversationId` or `roomConversationId`); how many went. */
  dismissChat: (conversationId: string) => Promise<void>;
  /**
   * The item at a wake's position on the account's own topic, read on the app's live stack
   * (`wakePosition.ts`). A read that failed throws.
   */
  readPosition: (userId: string, position: { type: string; p: number }) => Promise<WakeItem>;
  /** Count the account's unread and set the icon's badge (and the notification directory's base). */
  recountBadge: (userId: string) => Promise<void>;
  /** One mailbox pull through the headless pull, held to `budgetMs`; its outcome's name. */
  pullMailbox: (userId: string, budgetMs: number) => Promise<string>;
  /** The account a wake's tag names on this phone, or null. */
  accountForTag: (tag: string | null) => Promise<string | null>;
  /** The headless prekey look for that device, held to `budgetMs`; its outcome's name. */
  lookAtPrekeys: (userId: string, deviceId: string, budgetMs: number) => Promise<string>;
  /**
   * The account's wants-pending pass on the app's live stack, its answers sent, held to
   * `budgetMs`; its outcome's name.
   */
  answerArchiveWants: (userId: string, budgetMs: number) => Promise<string>;
  /** Open a ring's end seal `r` (base64) and end the CallKit call it names; its outcome's name. */
  endRing: (userId: string, r: string) => Promise<string>;
  /**
   * The phone's push-topic pass, held to `budgetMs` and never rejecting (`refreshWithin`): a
   * phone left closed still re-registers its topics before Orama forgets them.
   */
  refreshPushTopics: (budgetMs: number) => Promise<unknown>;
  now: () => number;
  budgetMs: number;
  deadlineMs: number;
}

/** Outcomes of the shared runners that did the work (named in their own modules). */
const PULL_DID_WORK = new Set(["pulled_live", "pulled"]);
const LOOK_DID_WORK = new Set(["published_live", "queued_live", "published", "queued"]);
const WANTS_DID_WORK = new Set(["answered"]);
const RUNNER_FAILED = new Set(["failed", "pull_timeout", "live_unreachable"]);

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/**
 * The task's one call: what the payload is, and what it is owed. Resolves on every
 * path, within `deadlineMs`, to the result iOS is to be given.
 */
export async function handleIosBackgroundWake(
  body: { data?: unknown; error?: unknown },
  deps: IosWakeDeps,
): Promise<IosWakeReport> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<IosWakeReport>(resolve => {
    timer = setTimeout(
      () => resolve(make("deadline", typeOf(body), null, BACKGROUND_RESULT.failed)),
      deps.deadlineMs,
    );
  });
  const work = route(body, deps).catch(err =>
    make(
      "failed",
      typeOf(body),
      err instanceof Error ? err.message : String(err),
      BACKGROUND_RESULT.failed,
    ),
  );
  try {
    // MUTATION: the deadline dropped — a step that never settles holds the
    // completion handler past Apple's 30 s and the app is killed.
    return report(await Promise.race([work, deadline]));
  } finally {
    clearTimeout(timer);
  }
}

function make(
  outcome: IosWakeOutcome,
  type: string | null,
  detail: string | null,
  result: BackgroundResult,
): IosWakeReport {
  return { outcome, type, detail, result };
}

const nothing = (outcome: IosWakeOutcome, type: string | null, detail: string | null = null) =>
  make(outcome, type, detail, BACKGROUND_RESULT.noData);

/**
 * The wake's keys: the APNs payload's top-level custom keys, which expo-notifications hands the
 * task one level down. Its iOS consumer (`BackgroundEventTransformer.transform`) runs the task
 * with `{ data: <the custom keys, aps removed, + dataString>, notification, aps }`, the
 * `NotificationTaskPayload`, and expo-task-manager passes that as the task's `data`: the type is
 * at `body.data.data.type`. Reading `body.data.type` found nothing on every iOS wake there ever
 * was (`no_wake`, type null, for a sibling's read).
 * MUTATION: `body.data` read as the keys — every wake is `no_wake`.
 */
function wakeOf(body: { data?: unknown }): Record<string, unknown> | null {
  const payload = body.data;
  if (payload === null || typeof payload !== "object") return null;
  const keys = (payload as { data?: unknown }).data;
  return keys !== null && typeof keys === "object" ? (keys as Record<string, unknown>) : null;
}

function typeOf(body: { data?: unknown }): string | null {
  return str(wakeOf(body)?.type);
}

function report(r: IosWakeReport): IosWakeReport {
  const fields = { outcome: r.outcome, type: r.type, detail: r.detail, result: r.result };
  if (r.result === BACKGROUND_RESULT.failed) logger.warn("wake.ios_background", fields);
  else logger.info("wake.ios_background", fields);
  return r;
}

async function route(
  body: { data?: unknown; error?: unknown },
  deps: IosWakeDeps,
): Promise<IosWakeReport> {
  // MUTATION: run on Android too — a Play phone's wake (were it ever handed to
  // expo-notifications) would be pulled here AND by the native wake's task.
  if (deps.platform !== "ios") return nothing("not_ios", typeOf(body));
  // MUTATION: not asked — the run waits its budget on a session a store that cannot be opened
  //   never gives, and every reader on the way opens it again.
  const store = await deps.storeVerdict();
  if (store !== "open") return nothing("store_unusable", typeOf(body), store);
  if (body.error !== null && body.error !== undefined) {
    const msg = body.error instanceof Error ? body.error.message : String(body.error);
    return make("task_error", typeOf(body), msg, BACKGROUND_RESULT.failed);
  }
  const wake = wakeOf(body);
  const type = str(wake?.type);
  if (!wake || !type) return nothing("no_wake", type);

  let badgeAt: { type: string; p: number } | null = null;
  let deviceId: string | null = null;
  let ringSeal: string | null = null;
  let wants = false;
  // An alert deposit pulls nothing here (the NSE told it; the app's own connection pulls), but
  // its run of the app's JavaScript still re-registers a due push topic.
  let refreshOnly = false;
  switch (type) {
    case "badge.sync":
      // MUTATION: `conversationId` read from the wake — none carries one any more, and
      // every read on another device would leave this one's notifications standing.
      badgeAt = wakePositionOf(wake);
      if (!badgeAt) return nothing("badge_sync_unnamed", type);
      break;
    case "deposit":
      // MUTATION: every deposit pulled — an alert deposit seen in the foreground
      // pulls a second time beside the app's own connected pull.
      if (wake.background !== true) refreshOnly = true;
      break;
    case "prekeys_low":
      deviceId = str(wake.deviceId);
      if (!deviceId) return nothing("prekeys_low_unnamed", type);
      break;
    case "ring.end":
      ringSeal = str(wake.r);
      if (!ringSeal) return nothing("ring_end_unsealed", type);
      break;
    case "archive_wants":
      // MUTATION: left to `unhandled_type` — a holder's app woken for a want answers nothing,
      // and the joining device waits for that app to come to the front.
      wants = true;
      break;
    default:
      return nothing("unhandled_type", type);
  }
  // No wake names an account: every one carries the device's tag, mapped on this
  // phone. A `recipientUserId` a wake might carry is never read.
  // MUTATION: `recipientUserId` believed — a wake naming an account would act for it.
  const recipient = await deps.accountForTag(str(wake.t));
  if (!recipient) return nothing("tag_unknown", type);

  const startedAt = deps.now();
  const remaining = () => Math.max(0, deps.budgetMs - (deps.now() - startedAt));
  const app = await deps.settleApp(remaining());
  if (app.kind === "signed_out") return nothing("no_active_account", type, app.why);
  if (app.kind === "deadline") return nothing("app_not_live", type);
  // MUTATION: the account not compared — another account's read takes this
  // account's notifications down and counts its badge.
  if (app.userId !== recipient) return nothing("other_account", type);
  // MUTATION: refreshed only beside the work — an alert deposit that ran the app's JavaScript
  // re-registers nothing, and Orama forgets the topic at 7 days.
  if (refreshOnly) {
    await deps.refreshPushTopics(remaining());
    return nothing("deposit_alert", type);
  }

  // The wake ran the app's JavaScript: the push topics are registered again when that is due
  // (7 days ± 2), beside the work and within the same budget.
  const [done] = await Promise.all([
    act(deps, recipient, type, { badgeAt, ringSeal, deviceId, wants }, remaining),
    deps.refreshPushTopics(remaining()),
  ]);
  return done;
}

async function act(
  deps: IosWakeDeps,
  recipient: string,
  type: string,
  named: {
    badgeAt: { type: string; p: number } | null;
    ringSeal: string | null;
    deviceId: string | null;
    wants: boolean;
  },
  remaining: () => number,
): Promise<IosWakeReport> {
  const { badgeAt, ringSeal, deviceId, wants } = named;
  if (wants) {
    const answered = await deps.answerArchiveWants(recipient, remaining());
    return make("wants_answered", type, answered, resultOf(answered, WANTS_DID_WORK));
  }
  if (badgeAt !== null) {
    const item = await deps.readPosition(recipient, badgeAt);
    const conversationId = item.kind === "item" ? item.keys.conversationId : undefined;
    // Nothing at the position, or another kind of event: two facts, named; nothing dismissed.
    if (!conversationId) {
      return make("badge_sync_unread", type, item.kind, BACKGROUND_RESULT.noData);
    }
    await deps.dismissChat(conversationId);
    await deps.recountBadge(recipient);
    return make("dismissed", type, null, BACKGROUND_RESULT.newData);
  }
  if (ringSeal !== null) {
    const ended = await deps.endRing(recipient, ringSeal);
    return make("ring_ended", type, ended, BACKGROUND_RESULT.noData);
  }
  if (deviceId !== null) {
    const looked = await deps.lookAtPrekeys(recipient, deviceId, remaining());
    return make("looked", type, looked, resultOf(looked, LOOK_DID_WORK));
  }
  const pulled = await deps.pullMailbox(recipient, remaining());
  // What the pull applied moved the read cursors; the badge follows them.
  if (PULL_DID_WORK.has(pulled)) await deps.recountBadge(recipient);
  return make("pulled", type, pulled, resultOf(pulled, PULL_DID_WORK));
}

function resultOf(outcome: string, didWork: Set<string>): BackgroundResult {
  if (RUNNER_FAILED.has(outcome)) return BACKGROUND_RESULT.failed;
  return didWork.has(outcome) ? BACKGROUND_RESULT.newData : BACKGROUND_RESULT.noData;
}
