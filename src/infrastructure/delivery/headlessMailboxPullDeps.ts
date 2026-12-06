/**
 * The real parts of the headless mailbox pull (`runHeadlessMailboxPull.ts`): the
 * app's own stack through `infraLifecycle` (`runWithTemporaryInfra`), the session
 * `authStore` restores (never a sign-in) and the gates `useDeviceServing` reads —
 * the same ones the headless prekey look uses (`headlessPrekeyLookDeps.ts`).
 */

import {
  appInfraState,
  appOwnsInfra,
  runWithTemporaryInfra,
} from "@/infrastructure/infraLifecycle";
import { restoreAccount, servingGates } from "@/infrastructure/sync/headlessPrekeyLookDeps";
import { HEADLESS_PULL_BUDGET_MS, type HeadlessPullDeps } from "./runHeadlessMailboxPull";

export function headlessMailboxPullDeps(): HeadlessPullDeps {
  return {
    appOwnsInfra,
    liveStack: userId => {
      const app = appInfraState();
      if (app.state === "none") return { absent: app.wanted ? "being-built" : "none" };
      if (app.state === "not-live") return { absent: "not-live" };
      if (app.userId !== userId) return { absent: "other-account" };
      const { infra } = app;
      return {
        serving: () => infra.mailboxNotifications.serving(),
        proveConnected: maxWaitMs => infra.rpc.proveAlive("deposit_wake", maxWaitMs),
        posted: () => infra.mailboxNotifications.posted(),
        pull: () => infra.mailboxNotifications.pull(),
        passesSettled: () => infra.mailboxNotifications.passesSettled(),
        lateNoticesSettled: () => infra.lateMissedNoticesSettled(),
      };
    },
    restoreAccount,
    // Taken live as a wake: the session bound, its admission held, nothing else
    // started until the run has pulled (`endWakeProfile`).
    withInfra: (userId, work) =>
      runWithTemporaryInfra(
        userId,
        (infra, app) =>
          work({
            ...servingGates(infra, userId, app),
            whenMailboxServing: budgetMs => infra.mailboxNotifications.whenServing(budgetMs),
            wakePull: () => infra.mailboxNotifications.wakePull(),
            endWakeProfile: () => infra.endWakeProfile(),
            drainOutbox: async budgetMs => {
              await infra.outboxFlusher.drainDue(budgetMs);
            },
            posted: () => infra.mailboxNotifications.posted(),
            pull: () => infra.mailboxNotifications.pull(),
            passesSettled: () => infra.mailboxNotifications.passesSettled(),
            lateNoticesSettled: () => infra.lateMissedNoticesSettled(),
          }),
        "wake",
      ),
    now: Date.now,
    budgetMs: HEADLESS_PULL_BUDGET_MS,
  };
}
