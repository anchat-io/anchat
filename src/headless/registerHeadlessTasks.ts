/**
 * The headless JS tasks the native side can start (AppRegistry.registerHeadlessTask).
 * Imported by the app's entry file (`index.js`) before the root component, because
 * a task must be registered when the bundle loads, not when a screen mounts: a
 * headless run has no screens.
 */

import { AppRegistry } from "react-native";
import { wakeMark } from "@/infrastructure/notify/wakeMark";

/**
 * The phone store's verdict for a task (`phoneStoreUsable`), said once by name, with how long the
 * task waited for it. A task that finds the store not usable (not open, or still opening past the
 * bound) returns at once: no stack is built, no session restored, nothing written, deleted or
 * unregistered, and every reader on the way does not open the store again against a key that is
 * gone. What the native side keeps (a decline's ledger entry) stays for the app's next start; an
 * account wake is handed back to the native composer as it came, so its generic notification is
 * still posted.
 *
 * The wait is part of the task's budget: the bound (`PHONE_STORE_USABLE_BOUND_MS`, 15 s) is under
 * every task's own (the decline's 25 s, the others' 45 s), and the task's work is given what is
 * left of its budget after it (`leftOf`), so the two together never pass the native timeout.
 */
async function storeWait(task: string): Promise<{ usable: boolean; waitedMs: number }> {
  const { getPhoneStoreVerdict, phoneStoreUsable } =
    await import("@/infrastructure/phoneStore/phoneStoreVerdict");
  const { logger } = await import("@/infrastructure/logger");
  const startedAt = Date.now();
  // MUTATION: not asked — each run restores a session over a store that cannot be opened.
  const usable = await phoneStoreUsable();
  const waitedMs = Date.now() - startedAt;
  const verdict = getPhoneStoreVerdict().kind;
  // How long the task waited for the open, every run: what a cold open costs a task on a phone.
  logger.info("headless.store_waited", { task, ms: waitedMs, verdict });
  if (!usable) logger.info("headless.store_unusable", { task, verdict });
  return { usable, waitedMs };
}

/** What is left of `budgetMs` once the task waited `waitedMs` for the store. */
function leftOf(budgetMs: number, waitedMs: number): number {
  // MUTATION: the whole budget again — the wait and the work together pass the native timeout.
  return Math.max(0, budgetMs - waitedMs);
}

/**
 * Beside a headless task's work, in the same budget: the phone's push-topic pass, so a phone
 * left closed re-registers its topic before Orama's 7-day TTL (the iPhone's half is the
 * silent-push task's, `iosBackgroundWake.ts`). It acts only when the
 * app's own stack serves an account in this process (`PushTopicKeeper.attach`); a stack the task
 * builds for itself runs its own serve pass. Never rejects (`refreshWithin`).
 */
async function pushTopicPassBeside(budgetMs: number): Promise<void> {
  const { pushTopicKeeper } = await import("@/infrastructure/notify/pushTopicRuntime");
  await pushTopicKeeper().refreshWithin("background", budgetMs);
}

/**
 * Counts this device's one-time prekey pool and fills it with the app's JS not
 * running (Android). The name is the one the native service starts
 * (`PrekeysLowWake.TASK_NAME`, anchat-ntfy). The data is what it was started with:
 * `{ user_id, device_id }`, from the server's wake.
 */
export const PREKEYS_LOW_TASK = "AnchatPrekeysLow";

AppRegistry.registerHeadlessTask(PREKEYS_LOW_TASK, () => async (data: unknown) => {
  const store = await storeWait(PREKEYS_LOW_TASK);
  if (!store.usable) return;
  const named = data as { user_id?: unknown; device_id?: unknown } | null;
  if (typeof named?.user_id !== "string" || typeof named.device_id !== "string") {
    // The native service never starts the task without both; if it did, say so
    // and look at nobody's pool.
    throw new Error(`${PREKEYS_LOW_TASK}: started without an account and a device`);
  }
  const { runHeadlessPrekeyLook, HEADLESS_LOOK_BUDGET_MS } =
    await import("@/infrastructure/sync/runHeadlessPrekeyLook");
  const { headlessLookDeps } = await import("@/infrastructure/sync/headlessPrekeyLookDeps");
  const budgetMs = leftOf(HEADLESS_LOOK_BUDGET_MS, store.waitedMs);
  await Promise.all([
    runHeadlessPrekeyLook(
      { userId: named.user_id, deviceId: named.device_id },
      { ...headlessLookDeps(), budgetMs },
    ),
    pushTopicPassBeside(budgetMs),
  ]);
});

/**
 * Reads the wants waiting for this holder account and answers them with the app not in front
 * (Android), on the server's want wake. The name is the one the native service
 * starts (`ArchiveWantsWake.TASK_NAME`, anchat-ntfy); the data `{ user_id }`.
 */
export const ARCHIVE_WANTS_TASK = "AnchatArchiveWants";

AppRegistry.registerHeadlessTask(ARCHIVE_WANTS_TASK, () => async (data: unknown) => {
  const store = await storeWait(ARCHIVE_WANTS_TASK);
  if (!store.usable) return;
  const named = data as { user_id?: unknown } | null;
  if (typeof named?.user_id !== "string") {
    throw new Error(`${ARCHIVE_WANTS_TASK}: started without an account`);
  }
  const { runHeadlessArchiveWants, HEADLESS_WANTS_BUDGET_MS } =
    await import("@/infrastructure/sync/runHeadlessArchiveWants");
  const { headlessWantsDeps } = await import("@/infrastructure/sync/headlessArchiveWantsDeps");
  const budgetMs = leftOf(HEADLESS_WANTS_BUDGET_MS, store.waitedMs);
  await Promise.all([
    runHeadlessArchiveWants({ userId: named.user_id }, { ...headlessWantsDeps(), budgetMs }),
    pushTopicPassBeside(budgetMs),
  ]);
});

/**
 * Pulls and opens this device's mailbox with the app's JS not running (Android),
 * on the server's deposit wake, and posts what the opened deposits are owed. The
 * name is the one the native service starts (`DepositWake.TASK_NAME`,
 * anchat-ntfy); the data is `{ user_id }`.
 */
export const MAILBOX_DEPOSIT_TASK = "AnchatMailboxDeposit";

AppRegistry.registerHeadlessTask(MAILBOX_DEPOSIT_TASK, () => async (data: unknown) => {
  // The wake's timeline (`wakeMark`), first thing in the task.
  wakeMark("js_task_entered");
  const store = await storeWait(MAILBOX_DEPOSIT_TASK);
  if (!store.usable) return;
  const named = data as { user_id?: unknown } | null;
  if (typeof named?.user_id !== "string") {
    throw new Error(`${MAILBOX_DEPOSIT_TASK}: started without an account`);
  }
  const { runHeadlessMailboxPull, HEADLESS_PULL_BUDGET_MS } =
    await import("@/infrastructure/delivery/runHeadlessMailboxPull");
  const { headlessMailboxPullDeps } =
    await import("@/infrastructure/delivery/headlessMailboxPullDeps");
  const budgetMs = leftOf(HEADLESS_PULL_BUDGET_MS, store.waitedMs);
  await Promise.all([
    runHeadlessMailboxPull({ userId: named.user_id }, { ...headlessMailboxPullDeps(), budgetMs }),
    pushTopicPassBeside(budgetMs),
  ]);
});

/**
 * Reads an account wake's item at its position on the account's own feed and hands the wake back
 * to the native composer (Android): a wake names no id, only `p`
 * (`PositionWake`, `AnchatWakePositionTaskService`). The data is `{ user_id, wake }`: the account
 * the wake's tag maps to on this phone, and the wake's JSON as it came.
 */
export const WAKE_POSITION_TASK = "AnchatWakePosition";

AppRegistry.registerHeadlessTask(WAKE_POSITION_TASK, () => async (data: unknown) => {
  wakeMark("js_task_entered");
  const named = data as { user_id?: unknown; wake?: unknown } | null;
  if (typeof named?.user_id !== "string" || typeof named.wake !== "string") {
    throw new Error(`${WAKE_POSITION_TASK}: started without an account and a wake`);
  }
  const { runHeadlessWakePosition, HEADLESS_POSITION_BUDGET_MS } =
    await import("./wakePositionTask");
  const store = await storeWait(WAKE_POSITION_TASK);
  const budgetMs = leftOf(HEADLESS_POSITION_BUDGET_MS, store.waitedMs);
  const { wakePositionHandBackDeps, wakePositionTaskDeps } = await import("./wakePositionTaskDeps");
  if (!store.usable) {
    // Handed back to the native composer as it came: posted with its type's generic wording, as
    // a wake whose item could not be read is. The native side posts nothing of a message on its
    // own when the task ends, so returning here would drop it. No topic pass beside it.
    // MUTATION: returned with nothing posted — a message on a refused store is never told.
    await runHeadlessWakePosition(
      { userId: named.user_id, wake: named.wake },
      { ...wakePositionHandBackDeps(), budgetMs },
    );
    return;
  }
  await Promise.all([
    runHeadlessWakePosition(
      { userId: named.user_id, wake: named.wake },
      { ...wakePositionTaskDeps(), budgetMs },
    ),
    pushTopicPassBeside(budgetMs),
  ]);
});

/**
 * Sends a Decline pressed on the incoming-call notification (Android): the native receiver wrote
 * it to its ledger and started this task (`AnchatCallDeclineTaskService.TASK_NAME`, anchat-ntfy).
 * The data is `{ call_id }`: the ledger's entry. No topic pass beside it: the decline's budget is
 * the caller's ring window, and nothing else may hold the network meanwhile.
 */
export const CALL_DECLINE_TASK = "AnchatCallDecline";

AppRegistry.registerHeadlessTask(CALL_DECLINE_TASK, () => async (data: unknown) => {
  // The ledger's entry stays as the native receiver wrote it: the app declines it again at its
  // next start or foreground (`replayHeldDeclines`), once the store opened.
  const store = await storeWait(CALL_DECLINE_TASK);
  if (!store.usable) return;
  const named = data as { call_id?: unknown } | null;
  if (typeof named?.call_id !== "string") {
    throw new Error(`${CALL_DECLINE_TASK}: started without a call`);
  }
  const { runHeadlessCallDecline, HEADLESS_DECLINE_BUDGET_MS } =
    await import("@/calling/delivery/runHeadlessCallDecline");
  const { headlessCallDeclineDeps } = await import("@/calling/delivery/headlessCallDeclineDeps");
  // The native timeout is 30 s: the store's wait and the decline share the decline's 25 s.
  await runHeadlessCallDecline(
    { callId: named.call_id },
    { ...headlessCallDeclineDeps(), budgetMs: leftOf(HEADLESS_DECLINE_BUDGET_MS, store.waitedMs) },
  );
});
