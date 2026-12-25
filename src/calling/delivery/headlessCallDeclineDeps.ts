/**
 * The real parts of the headless decline (`runHeadlessCallDecline.ts`): the native ledger
 * (`callDeclineLedger.ts`), the app's own stack and its decline through `infraLifecycle` and
 * `CallKeepService`, and a stack built as a push wake builds it (`runWithTemporaryInfra(…,
 * "wake")`), whose call judge answers the declined ring — the same gates the headless mailbox
 * pull reads (`headlessMailboxPullDeps.ts`).
 */

import {
  appInfraState,
  appOwnsInfra,
  runWithTemporaryInfra,
} from "@/infrastructure/infraLifecycle";
import { restoreAccount, servingGates } from "@/infrastructure/sync/headlessPrekeyLookDeps";
import { listCallDeclines, settleCallDecline } from "@/calling/native/callDeclineLedger";
import { headlessCallJudgeFor, keptRingsOf } from "./headlessRingWiring";
import { HEADLESS_DECLINE_BUDGET_MS, type HeadlessDeclineDeps } from "./runHeadlessCallDecline";

export function headlessCallDeclineDeps(): HeadlessDeclineDeps {
  return {
    entry: async callId => (await listCallDeclines()).find(e => e.callId === callId) ?? null,
    settle: settleCallDecline,
    appOwnsInfra,
    app: {
      decline: async payload => {
        const { getCallKeepService } = await import("@/calling/native/CallKeepService");
        return getCallKeepService().declineFromNotification(payload);
      },
      settleWhenDelivered: async (ledgerCallId, taken, budgetMs) => {
        const { settleWhenDelivered } = await import("@/calling/native/notificationDecline");
        return settleWhenDelivered(ledgerCallId, taken, budgetMs);
      },
    },
    liveStack: account => {
      const app = appInfraState();
      if (app.state === "none") return { absent: app.wanted ? "being-built" : "none" };
      if (app.state === "not-live") return { absent: "not-live" };
      if (account !== null && app.userId !== account) return { absent: "other-account" };
      const { infra } = app;
      return {
        // Only the liveness proof: no presence is said by it (the socket answers a ping).
        proveConnected: maxWaitMs => infra.rpc.proveAlive("call_decline", maxWaitMs),
      };
    },
    restoreAccount,
    // Taken live as a wake: the session bound, its admission held, nothing else started (no
    // presence), until the run has answered (`endWakeProfile`).
    withInfra: (userId, work) =>
      runWithTemporaryInfra(
        userId,
        (infra, app) =>
          work({
            ...servingGates(infra, userId, app),
            appWanted: () => app.whenWanted(),
            answerKeptDeclines: () =>
              headlessCallJudgeFor(infra, userId).answerKeptDeclines(keptRingsOf(infra)),
            wakePull: () => infra.mailboxNotifications.wakePull(),
            whenMailboxServing: budgetMs => infra.mailboxNotifications.whenServing(budgetMs),
            pull: () => infra.mailboxNotifications.pull(),
            endWakeProfile: () => infra.endWakeProfile(),
            drainOutbox: async budgetMs => {
              await infra.outboxFlusher.drainDue(budgetMs);
            },
          }),
        "wake",
      ),
    now: Date.now,
    budgetMs: HEADLESS_DECLINE_BUDGET_MS,
  };
}
