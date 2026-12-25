/**
 * The headless JS tasks the native side can start (AppRegistry.registerHeadlessTask).
 * Imported by the app's entry file (`index.js`) before the root component, because
 * a task must be registered when the bundle loads, not when a screen mounts: a
 * headless run has no screens.
 */

import { AppRegistry } from "react-native";
import { wakeMark } from "@/infrastructure/notify/wakeMark";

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
  const named = data as { user_id?: unknown; device_id?: unknown } | null;
  if (typeof named?.user_id !== "string" || typeof named.device_id !== "string") {
    // The native service never starts the task without both; if it did, say so
    // and look at nobody's pool.
    throw new Error(`${PREKEYS_LOW_TASK}: started without an account and a device`);
  }
  const { runHeadlessPrekeyLook, HEADLESS_LOOK_BUDGET_MS } = await import(
    "@/infrastructure/sync/runHeadlessPrekeyLook"
  );
  await Promise.all([
    runHeadlessPrekeyLook({ userId: named.user_id, deviceId: named.device_id }),
    pushTopicPassBeside(HEADLESS_LOOK_BUDGET_MS),
  ]);
});

/**
 * Reads the wants waiting for this holder account and answers them with the app not in front
 * (Android), on the server's want wake. The name is the one the native service
 * starts (`ArchiveWantsWake.TASK_NAME`, anchat-ntfy); the data `{ user_id }`.
 */
export const ARCHIVE_WANTS_TASK = "AnchatArchiveWants";

AppRegistry.registerHeadlessTask(ARCHIVE_WANTS_TASK, () => async (data: unknown) => {
  const named = data as { user_id?: unknown } | null;
  if (typeof named?.user_id !== "string") {
    throw new Error(`${ARCHIVE_WANTS_TASK}: started without an account`);
  }
  const { runHeadlessArchiveWants, HEADLESS_WANTS_BUDGET_MS } = await import(
    "@/infrastructure/sync/runHeadlessArchiveWants"
  );
  await Promise.all([
    runHeadlessArchiveWants({ userId: named.user_id }),
    pushTopicPassBeside(HEADLESS_WANTS_BUDGET_MS),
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
  const named = data as { user_id?: unknown } | null;
  if (typeof named?.user_id !== "string") {
    throw new Error(`${MAILBOX_DEPOSIT_TASK}: started without an account`);
  }
  const { runHeadlessMailboxPull, HEADLESS_PULL_BUDGET_MS } = await import(
    "@/infrastructure/delivery/runHeadlessMailboxPull"
  );
  await Promise.all([
    runHeadlessMailboxPull({ userId: named.user_id }),
    pushTopicPassBeside(HEADLESS_PULL_BUDGET_MS),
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
  const { runHeadlessWakePosition, HEADLESS_POSITION_BUDGET_MS } = await import(
    "./wakePositionTask"
  );
  await Promise.all([
    runHeadlessWakePosition({ userId: named.user_id, wake: named.wake }),
    pushTopicPassBeside(HEADLESS_POSITION_BUDGET_MS),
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
  const named = data as { call_id?: unknown } | null;
  if (typeof named?.call_id !== "string") {
    throw new Error(`${CALL_DECLINE_TASK}: started without a call`);
  }
  const { runHeadlessCallDecline } = await import("@/calling/delivery/runHeadlessCallDecline");
  await runHeadlessCallDecline({ callId: named.call_id });
});
