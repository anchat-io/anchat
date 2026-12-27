/**
 * The real parts of the Android position task (`wakePositionTask.ts`). Nothing here is a second
 * copy of something the app does: the stack is the app's own (`appInfraState`) or one the
 * lifecycle builds the way a cold start does (`runWithTemporaryInfra`), the session the one
 * `authStore` restores (`restoreAccount`, never a sign-in), the gates the headless tasks share
 * (`servingGates`), and the read is `wakePosition.ts`'s.
 */

import { isOwnLinkJoinAlert, SECURITY_ALERT_PUSH_TYPE } from "@/features/deviceLink/linkApproving";
import {
  advanceFeedToldThrough,
  dropNtfyOwnLinkAlert,
  feedToldThrough,
  postNtfyFeedWakes,
  postNtfyResolvedWake,
} from "anchat-ntfy";
import {
  appInfraState,
  appOwnsInfra,
  runWithTemporaryInfra,
} from "@/infrastructure/infraLifecycle";
import { restoreAccount, servingGates } from "@/infrastructure/sync/headlessPrekeyLookDeps";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { stackWakeReader, type WakePositionReader } from "@/infrastructure/notify/wakePosition";
import { HEADLESS_POSITION_BUDGET_MS, type WakePositionDeps } from "./wakePositionTask";

function readerOf(infra: LocalFirstInfra): WakePositionReader {
  return stackWakeReader({
    rpc: infra.rpc,
    db: infra.db,
    deviceId: () => readDeviceInstallId(infra.devicePrekeySecretRepo),
  });
}

export function wakePositionTaskDeps(): WakePositionDeps {
  return {
    withStack: async <T>(
      userId: string,
      budgetMs: number,
      work: (reader: WakePositionReader) => Promise<T>,
    ): Promise<{ ran: true; value: T } | { ran: false; absent: string }> => {
      if (appOwnsInfra()) {
        const app = appInfraState();
        if (app.state !== "live") return { ran: false, absent: `app_${app.state}` };
        if (app.userId !== userId) return { ran: false, absent: "app_other_account" };
        // Behind, React Native stopped the stack's timers and its socket may be closed: proved
        // (reconnected if it must) before anything is asked on it.
        if (!(await app.infra.rpc.proveAlive("deposit_wake", budgetMs))) {
          return { ran: false, absent: "live_unreachable" };
        }
        return { ran: true, value: await work(readerOf(app.infra)) };
      }
      const account = await restoreAccount();
      if (account.kind === "none") return { ran: false, absent: "no_stored_session" };
      if (account.userId !== userId) return { ran: false, absent: "other_account" };
      const startedAt = Date.now();
      const left = () => Math.max(0, budgetMs - (Date.now() - startedAt));
      const ran = await runWithTemporaryInfra(
        userId,
        async (infra, app): Promise<{ ran: true; value: T } | { ran: false; absent: string }> => {
          const gates = servingGates(infra, userId, app);
          const standing = await gates.standing();
          if (standing !== "member") return { ran: false, absent: `not_serving:${standing}` };
          const bound = await gates.whenSessionBound(left());
          if (bound !== "bound") return { ran: false, absent: `session_${bound}` };
          return { ran: true, value: await work(readerOf(infra)) };
        },
      );
      return ran.ran ? ran.value : { ran: false, absent: ran.why };
    },
    post: (userId, wake) => postNtfyResolvedWake(userId, wake),
    isOwnLinkJoin: deviceId => isOwnLinkJoinAlert({ type: SECURITY_ALERT_PUSH_TYPE, deviceId }),
    dropOwnLinkAlert: (userId, p) => dropNtfyOwnLinkAlert(userId, p),
    postFeed: (userId, wakes, max) => postNtfyFeedWakes(userId, wakes, max),
    toldThrough: userId => feedToldThrough(userId),
    advanceToldThrough: (userId, seq) => advanceFeedToldThrough(userId, seq),
    now: Date.now,
    budgetMs: HEADLESS_POSITION_BUDGET_MS,
  };
}

/**
 * The run's parts over a phone store that cannot be used (refused, or still opening past its
 * bound): no stack, no session and no store read, so the wake is handed back to the native composer
 * as it came (`no_stack`, `store_unusable`) and posted with its type's generic wording, as a wake
 * whose item could not be read is. A message's wake is never ended with nothing posted. The rest
 * (the post, the feed's told position) is native and reads nothing of the store.
 */
export function wakePositionHandBackDeps(): WakePositionDeps {
  return {
    ...wakePositionTaskDeps(),
    // MUTATION: the app's stack or a stored session asked for — a read over a store that cannot
    //   be opened, opening it again against a key that is gone.
    withStack: async () => ({ ran: false, absent: "store_unusable" }),
  };
}
