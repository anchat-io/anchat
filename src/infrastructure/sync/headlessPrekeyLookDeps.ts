/**
 * The real parts of the headless prekey look: the app's own stack,
 * session and gates, seen through the narrow `HeadlessLookDeps` the run is
 * written against (runHeadlessPrekeyLook.ts). Kept apart so the run's decisions
 * can be exercised with fakes for every outcome, without a database or a socket.
 *
 * NOTHING HERE IS A SECOND COPY of how a cold start works. The stack comes from
 * `infraLifecycle` (`runWithTemporaryInfra`: the same builder, the same
 * `goLive`, the normal `shutdown`, on the lifecycle's own chain). The session is
 * the one `authStore` restores and the JWT session manager refreshes from the
 * stored refresh token (tier 1); the wallet — the only thing a sign-in would
 * need — is a React provider and is not here, which is exactly what keeps this
 * from ever signing anyone in. The gates are the facts `useDeviceServing` reads.
 * Beside the app, the stack is the app's own (`appInfraState`), used as it stands.
 */

import {
  appInfraState,
  appOwnsInfra,
  runWithTemporaryInfra,
} from "@/infrastructure/infraLifecycle";
import { DEVICE_SESSION_BOUND } from "@/infrastructure/auth/DeviceSessionBinder";
import { unaskedRunStandDown } from "@/infrastructure/auth/refreshStandDown";
import { thisDeviceStanding } from "@/infrastructure/crypto/deviceStanding";
import { openRestorePath } from "@/data/repositories/AccountRestoreRepository";
import { getConnectionLayer } from "@/infrastructure/sync/connection";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import { authStore } from "@/state/stores/authStore";
import type { LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  HEADLESS_LOOK_BUDGET_MS,
  type HeadlessLiveLook,
  type HeadlessLookDeps,
  type HeadlessLookInfra,
} from "./runHeadlessPrekeyLook";
import { wakeMark } from "@/infrastructure/notify/wakeMark";

/**
 * The account this phone holds a stored, authenticated session for, restored the
 * way a launch restores it, and nothing that would sign in:
 *
 *  - the SDK client exists (a launch makes it in `useAppInitialization`);
 *  - `authStore` restores what was persisted — only a FULLY authenticated state
 *    is ever persisted, so a half-finished signup is never restored;
 *  - the device registry lists that account (read strictly: an unreadable
 *    registry throws, it does not read as "no account");
 *  - the SDK's session slot is that account's, nothing is signing out or
 *    vanishing it, and a refresh token is stored for it — without one the only way
 *    to a JWT is the wallet's signature, which is not here.
 */
export async function restoreAccount(): ReturnType<HeadlessLookDeps["restoreAccount"]> {
  const connection = getConnectionLayer();
  if (!connection.isInitialized()) await connection.initialize();
  // One read: a task has its own budget, and a session that could not be read is not a signed-out
  // one (the auth store publishes nothing for it).
  if (!(await authStore.restoreSession({ once: true }))) {
    return { kind: "none", why: "the stored session could not be read" };
  }
  const auth = authStore.getState();
  if (auth.status !== "authenticated" || !auth.userId || !auth.rootId) {
    return { kind: "none", why: `no authenticated session is stored (status=${auth.status})` };
  }
  const accounts = await SeedStorage.readDeviceAccountsStrict();
  if (!accounts.some(a => a.userId === auth.userId && a.rootId === auth.rootId)) {
    return { kind: "none", why: "the device registry does not list the account" };
  }
  const standDown = unaskedRunStandDown(auth);
  if (standDown) return { kind: "none", why: standDown };
  if (!(await connection.hasRefreshToken())) {
    return { kind: "none", why: "no refresh token is stored for the account" };
  }
  wakeMark("account_restored");
  return { kind: "account", userId: auth.userId };
}

/**
 * The standing `useThisDeviceStanding` reads: our own roster record and the
 * admission row, by server time.
 */
async function standingOf(infra: LocalFirstInfra, userId: string): Promise<string> {
  const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
  const standing = await thisDeviceStanding(
    {
      ownRoster: infra.ownRosterRepo,
      admission: infra.ownDeviceAdmissionRepo,
      openRestorePath: id => openRestorePath(infra.db, id),
    },
    userId,
    deviceId,
    infra.serverClock.nowMs(),
  );
  return standing.kind;
}

/**
 * The app's gates as a headless run reads them (`useDeviceServing`): where this
 * device stands on its roster, and whether its session is bound. Shared by every
 * headless task (the prekey look, the mailbox pull).
 */
export function servingGates(
  infra: LocalFirstInfra,
  userId: string,
  app: { whenWanted: () => Promise<void> },
): Pick<HeadlessLookInfra, "standing" | "whenSessionBound"> {
  return {
    standing: () => standingOf(infra, userId),
    // `useSessionBound`: bound already, or told the moment it is. Ends on the
    // budget (a fact: Android ends the task then) or when the app asks for the
    // chain — whichever comes first, and the other two are let go.
    whenSessionBound: budgetMs => {
      if (infra.hasBoundSession()) return Promise.resolve("bound");
      return new Promise(resolve => {
        const timer = setTimeout(() => settle("deadline"), budgetMs);
        let off: () => void = () => undefined;
        function settle(how: "bound" | "app_wanted" | "deadline"): void {
          off();
          clearTimeout(timer);
          resolve(how);
        }
        off = infra.emitter.on(DEVICE_SESSION_BOUND, () => settle("bound"));
        void app.whenWanted().then(() => settle("app_wanted"));
      });
    },
  };
}

/** The look and the wait for what it queued, on whichever stack makes it. */
function lookOf(
  infra: LocalFirstInfra,
  userId: string,
): Pick<HeadlessLookInfra, "deviceId" | "look" | "drain" | "unsettledKeys"> {
  return {
    deviceId: () => readDeviceInstallId(infra.devicePrekeySecretRepo),
    look: () => infra.lookAtOneTimePrekeys(),
    drain: async budgetMs => {
      await infra.outboxFlusher.drainDue(budgetMs);
    },
    unsettledKeys: () => infra.outboxRepo.unsettledOneTimePrekeys(userId),
  };
}

/** The run's view of a stack built for it. */
function viewOf(
  infra: LocalFirstInfra,
  userId: string,
  app: { whenWanted: () => Promise<void> },
): HeadlessLookInfra {
  return { ...lookOf(infra, userId), ...servingGates(infra, userId, app) };
}

/**
 * The run's view of the app's own stack, live behind: the same look, the same
 * standing, the binding the stack already has, and the connection proved before
 * anything is asked on it (its timers were stopped, `LivenessHint`).
 */
function liveViewOf(infra: LocalFirstInfra, userId: string): HeadlessLiveLook {
  return {
    ...lookOf(infra, userId),
    standing: () => standingOf(infra, userId),
    sessionBound: () => infra.hasBoundSession(),
    proveConnected: maxWaitMs => infra.rpc.proveAlive("prekeys_low_wake", maxWaitMs),
  };
}

export function headlessLookDeps(): HeadlessLookDeps {
  return {
    appOwnsInfra,
    liveStack: userId => {
      const app = appInfraState();
      if (app.state === "none") return { absent: app.wanted ? "being-built" : "none" };
      if (app.state === "not-live") return { absent: "not-live" };
      if (app.userId !== userId) return { absent: "other-account" };
      return liveViewOf(app.infra, userId);
    },
    restoreAccount,
    withInfra: (userId, work) =>
      runWithTemporaryInfra(userId, (infra, app) => work(viewOf(infra, userId, app))),
    now: Date.now,
    budgetMs: HEADLESS_LOOK_BUDGET_MS,
  };
}
