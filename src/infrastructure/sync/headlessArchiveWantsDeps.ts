/**
 * The real parts of the headless wants pass: the app's own stack, session
 * and gates — the same ones the headless prekey look uses (`restoreAccount`, `servingGates`,
 * `runWithTemporaryInfra`), never a second copy of a cold start.
 */

import {
  appInfraState,
  appOwnsInfra,
  runWithTemporaryInfra,
} from "@/infrastructure/infraLifecycle";
import { restoreAccount, servingGates } from "./headlessPrekeyLookDeps";
import { HEADLESS_WANTS_BUDGET_MS, type HeadlessWantsDeps } from "./runHeadlessArchiveWants";

export function headlessWantsDeps(): HeadlessWantsDeps {
  return {
    appOwnsInfra,
    liveStack: userId => {
      const app = appInfraState();
      if (app.state === "none") return { absent: app.wanted ? "being-built" : "none" };
      if (app.state === "not-live") return { absent: "not-live" };
      if (app.userId !== userId) return { absent: "other-account" };
      const infra = app.infra;
      // The standing as every headless run reads it; the binding the stack already has.
      const { standing } = servingGates(infra, userId, { whenWanted: () => new Promise(() => {}) });
      return {
        standing,
        sessionBound: () => infra.hasBoundSession(),
        proveConnected: maxWaitMs => infra.rpc.proveAlive("archive_wants_wake", maxWaitMs),
        answer: () => infra.answerPendingArchiveWants(),
      };
    },
    restoreAccount,
    withInfra: (userId, work) =>
      runWithTemporaryInfra(userId, (infra, app) =>
        work({
          ...servingGates(infra, userId, app),
          answer: () => infra.answerPendingArchiveWants(),
        }),
      ),
    now: Date.now,
    budgetMs: HEADLESS_WANTS_BUDGET_MS,
  };
}
