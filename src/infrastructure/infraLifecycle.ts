/**
 * The lifecycle of the per-user local-first infra, owned by the process rather
 * than by a component.
 *
 * WHY THIS IS NOT A HOOK ANY MORE
 *
 * It was `useLocalFirstBootstrap`, which serialized builds and teardowns inside
 * ONE hook instance while the singleton it fed was module-level. The React root
 * can remount without the process ending — expo-router replaces the root route
 * on some `router.replace` calls — and a remounted AuthProvider brought a
 * second instance with its own chain that did not know the first existed. On
 * an account import that put two infra stacks for the same user live at once
 * (measured: infra#3.3 discarded as stale AFTER it was built and started,
 * infra#3.4 promoted), with the loser's LocalDb closing under code still using
 * it.
 *
 * WHO IS SIGNED IN IS A FACT OF `authStore`, not of a component's copy of it.
 * A fresh AuthProvider starts with `userId === undefined` because it has not
 * heard yet, not because anyone signed out. Driving teardown from that copy is
 * what made a remount look like a logout. So the lifecycle follows `authStore`
 * directly: same user → nothing to do, which is what makes a remount a no-op;
 * a different user → shut the old one down completely, then build; signed out →
 * shut down.
 *
 * ORDERING THE TEARDOWN PATHS RELY ON IS UNCHANGED. Logout, Forget, Vanish and
 * the duress destruct all quiesce writers and wipe while the infra is still the
 * singleton, and end with `authStore.clearSession()`. Only that flip shuts the
 * infra down, exactly as before.
 *
 * Every step still runs on one promise chain with a generation token checked
 * after each await, so A → B → C can never overlap.
 */

import { authStore } from "@/state/stores/authStore";
import type { AuthState } from "@/domain/auth";
import { ENV } from "@/config/env";
import * as Application from "expo-application";
import { Platform } from "react-native";
import { teardownLog } from "./logger/teardownLog";
import {
  createLocalFirstInfra,
  setLocalFirstInfra,
  type LiveProfile,
  type LocalFirstInfra,
} from "./CompositionRoot";
// Static: the retire of an account sits on the one lifecycle chain, and an
// import fetched from the bundler at this moment holds every later build behind it.
import { endCallsForAccountTeardown, endLiveCallKeepManager } from "@/calling/managers/CallManager";
import { headlessCallJudgeFor } from "@/calling/delivery/headlessRingWiring";
import { wakeMark } from "@/infrastructure/notify/wakeMark";
import { onHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";
import {
  noteHistoryKeyAwaitingUnlock,
  releaseHistoryKeyAwaitingUnlock,
} from "@/infrastructure/keychain/historyKeySettle";
import { isDeviceLockWait } from "@/shared/keychain/keychainLock";

export interface InfraReadiness {
  /** The user the promoted infra belongs to, or null when none is promoted. */
  userId: string | null;
  /**
   * That user's account is live: it finished signup on this device and the
   * infra syncs for it (`goLive`). False during onboarding, while the infra
   * already serves the signup steps' own writes.
   */
  live: boolean;
  /** The last build failure for the user currently wanted, if any. */
  error: Error | null;
}

let current: {
  userId: string;
  infra: LocalFirstInfra;
  live: boolean;
  liveFailures: number;
  /** The live start's own retry, while one is armed: let go once it is live or retired. */
  liveRetry: ReturnType<typeof setTimeout> | null;
} | null = null;
// The user whose infra is being retired, from the moment the decision is made.
// Readiness drops for them at once, well before the singleton is cleared.
let retiring: string | null = null;
let wanted: string | null = null;
let lastError: { userId: string; error: Error } | null = null;
let generation = 0;
let chain: Promise<void> = Promise.resolve();
let started = false;
const listeners = new Set<() => void>();

// One object per change, not per read: React's useSyncExternalStore requires a
// snapshot that is referentially stable until something actually changed, and
// a fresh object on every read re-renders forever.
let snapshot: InfraReadiness = { userId: null, live: false, error: null };

function notify(): void {
  const promoted = current && current.userId !== retiring ? current : null;
  const next: InfraReadiness = {
    userId: promoted ? promoted.userId : null,
    live: promoted ? promoted.live : false,
    error: lastError && lastError.userId === wanted ? lastError.error : null,
  };
  if (
    next.userId === snapshot.userId &&
    next.live === snapshot.live &&
    next.error === snapshot.error
  )
    return;
  snapshot = next;
  for (const cb of Array.from(listeners)) {
    try {
      cb();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[infraLifecycle] listener threw", err);
    }
  }
}

/** The signed-in user the infra should belong to, or null. */
function signedInUser(state: AuthState): string | null {
  const signedIn = state.status === "authenticated" || state.status === "pending_encryption";
  return signedIn && state.userId ? state.userId : null;
}

// The early call ends started for an account on its way out: `follow` starts
// one and step 1 joins it, then drops it. An account wanted again drops it too,
// so a sign-out of that account later starts a fresh end.
const earlyCallEnds = new Map<string, Promise<void>>();

/**
 * End `userId`'s live call the moment it is on its way out, but KEEP the
 * CallManager: the sign-out may be reversed before the chain runs, and the app
 * must then still take calls. Step 1 resets it when the retire really happens.
 * A failure is reported and the retire goes on: a rejected chain would strand
 * every later build.
 */
function endCallEarly(userId: string): Promise<void> {
  const running = earlyCallEnds.get(userId);
  if (running) return running;
  const ending = (async () => {
    try {
      await endLiveCallKeepManager(userId);
    } catch (err) {
      teardownLog.warn("lifecycle.call_end_failed", { userId, error: String(err) });
    }
  })();
  earlyCallEnds.set(userId, ending);
  return ending;
}

/** The retire is real: whatever call is left ends and the manager is reset. */
async function resetCallsFor(userId: string): Promise<void> {
  try {
    await endCallsForAccountTeardown(userId);
  } catch (err) {
    teardownLog.warn("lifecycle.call_reset_failed", { userId, error: String(err) });
  }
}

// Resolvers of the waits a headless run has on "the app wants its own infra".
const appWantWaiters = new Set<() => void>();

function follow(userId: string | null): void {
  releaseRebuild(userId);
  // The app asks for an infra of its own: a headless run holding the chain stops
  // waiting on the network and lets go (`runWithTemporaryInfra`).
  if (userId) for (const resolve of Array.from(appWantWaiters)) resolve();

  // THE REMOUNT FIX. Asking again for the user already wanted changes nothing,
  // however many components ask and however often authStore re-emits. A build
  // that failed is the one exception: asking again is how it gets retried.
  if (userId === wanted && !(userId && lastError?.userId === userId)) return;

  wanted = userId;
  if (userId) earlyCallEnds.delete(userId);
  lastError = null;
  const myGen = ++generation;
  notify();

  // The user changed away from a promoted infra: its call ends NOW. The chain
  // below may be busy for a long time with an earlier task (a build, a live
  // start), and a call must not run on, waiting behind it, once its account is
  // gone.
  // A sign-out reversed before the chain runs still ends the call (accepted: it
  // was ending anyway) — but the manager stays, only step 1 resets it.
  if (current && current.userId !== userId) void endCallEarly(current.userId);

  chain = chain.then(async () => {
    // Step 1 — retire an infra that belongs to someone else.
    //
    // The singleton keeps pointing at the old, still-functional infra for the
    // whole of `shutdown()`. Components rendering concurrently call
    // `getLocalFirstInfra()` synchronously, and a null there throws out of a
    // render and takes the JS runtime down — the "logout crashes to the home
    // screen" class. It is cleared only once shutdown has fully run.
    if (current && current.userId !== wanted) {
      const previous = current;
      // The account's live call ends BEFORE its infra goes. `follow`
      // normally ended it the moment the user changed; this joins that end and
      // then resets the manager, ending anything left or seated since. Only
      // here and in `follow` — step 4 retires a build that never served a
      // call, and the CallManager belongs to the account, not to a build.
      await (earlyCallEnds.get(previous.userId) ?? Promise.resolve());
      earlyCallEnds.delete(previous.userId);
      await resetCallsFor(previous.userId);
      // CONSUMERS STOP BEFORE THE DATABASE CLOSES. Readiness drops first, and
      // React is given a turn to render that, so every hook gated on `ready`
      // has stopped scheduling work before `shutdown()` closes the LocalDb
      // under it. The old component-owned bootstrap got this ordering by
      // accident — it only began shutting down inside an effect, after React
      // had already rendered the signed-out state. Following authStore directly
      // made the shutdown start at the flip itself, and hooks still reading
      // the closing database surfaced as `LocalDb not initialized`.
      retiring = previous.userId;
      if (previous.liveRetry !== null) {
        clearTimeout(previous.liveRetry);
        previous.liveRetry = null;
      }
      notify();
      await new Promise(resolve => setTimeout(resolve, 0));
      try {
        await previous.infra.shutdown();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn("[infraLifecycle] previous infra shutdown failed", err);
      }
      current = null;
      retiring = null;
      setLocalFirstInfra(null);
      notify();
    }

    // Step 2 — superseded while waiting? The task for the newer request is
    // already queued behind this one.
    if (myGen !== generation) return;
    if (!wanted) return;
    if (current?.userId === wanted) return;

    // Step 3 — build.
    const userIdToBuild = wanted;
    // eslint-disable-next-line no-console
    console.log(`[infraLifecycle] building infra for userId=${userIdToBuild}`);
    let built: LocalFirstInfra;
    try {
      built = await buildInfraForUser(userIdToBuild);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[infraLifecycle] init failed", err);
      if (myGen === generation) {
        lastError = { userId: userIdToBuild, error: err as Error };
        notify();
        // A new database's layout needs the history key: refused for the lock (or in the
        // moment the Keystore lags the unlock), the build is asked again when it is readable.
        if (isDeviceLockWait(err)) rebuildAtUnlock(userIdToBuild, err);
      }
      return;
    }

    // Step 4 — superseded during the build. `createLocalFirstInfra` starts the
    // outbox flusher and the rpc before it returns, so an unwanted stack is
    // already running here and must be stopped, not merely dropped.
    if (myGen !== generation) {
      await built.shutdown().catch(() => undefined);
      return;
    }

    // Step 5 — promote.
    current = {
      userId: userIdToBuild,
      infra: built,
      live: false,
      liveFailures: 0,
      liveRetry: null,
    };
    setLocalFirstInfra(built);
    notify();
  });
}

/**
 * One more build once the history key is readable (`onHistoryVaultUnlocked`, fired by the
 * Keystore's catching up too: `historyKeySettle.ts`), for a build that met the lock. One-shot,
 * one listener; a build for another account, or one that went through, asks nothing.
 */
let rebuildArmed: { userId: string; off: () => void; heldRoot: string | null } | null = null;

function rebuildAtUnlock(userId: string, err: unknown): void {
  const previous = rebuildArmed;
  previous?.off();
  const off = onHistoryVaultUnlocked(() => {
    off();
    // Disarmed, the held root still noted: a rebuild that meets the lock again carries it, and
    // the account going lets it go.
    if (rebuildArmed?.off === off) {
      rebuildArmed = { userId, off: () => undefined, heldRoot: rebuildArmed.heldRoot };
    }
    if (wanted !== userId || lastError?.userId !== userId) return;
    // As an auth change does: the build, then the live start queued behind it.
    follow(userId);
    followLive();
  });
  // The signal must come: a refusal in the Keystore's lag is asked again already (where it was
  // mapped); a plain lock is held for the unlock, which no stack of this account hears.
  const pending = (err as { pending?: unknown } | null)?.pending === true;
  const { userId: signedIn, rootId } = authStore.getState();
  const held = !pending && signedIn === userId && rootId ? rootId : null;
  if (held) noteHistoryKeyAwaitingUnlock(held);
  // Armed again for the same account: a root it held before is still held, and still its own.
  const carried = previous?.userId === userId ? previous.heldRoot : null;
  if (previous && previous.userId !== userId && previous.heldRoot) {
    releaseHistoryKeyAwaitingUnlock(previous.heldRoot);
  }
  rebuildArmed = { userId, off, heldRoot: held ?? carried };
}

/** The account went: a rebuild armed for it asks nothing any more. */
function releaseRebuild(userId: string | null): void {
  if (!rebuildArmed || rebuildArmed.userId === userId) return;
  rebuildArmed.off();
  // The root held for its unlock is no one's wait any more.
  if (rebuildArmed.heldRoot) releaseHistoryKeyAwaitingUnlock(rebuildArmed.heldRoot);
  rebuildArmed = null;
}

/**
 * The account finished signup — or not yet. Onboarding builds the infra for
 * the signup steps' own writes; only an `authenticated` account syncs,
 * subscribes and reconciles. On the same promise chain as builds and
 * teardowns, so a live start never races either — and queued after the build
 * `follow` just queued for the same status, so a user already finished goes
 * live as soon as its infra is promoted.
 */
function followLive(): void {
  chain = chain.then(goLiveIfWanted);
}

async function goLiveIfWanted(): Promise<void> {
  const target = current;
  if (!target || target.live) return;
  // `wanted` is authStore's user; the status is read now, not when this was
  // queued — it may have changed while the chain was busy.
  if (target.userId !== wanted || target.userId === retiring) return;
  if (authStore.getState().status !== "authenticated") return;
  try {
    await target.infra.goLive();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[infraLifecycle] going live failed", err);
    if (current === target) {
      lastError = { userId: target.userId, error: err as Error };
      notify();
      // Tried again on its own: nothing else may change the status for the
      // rest of the session, and an account that never goes live syncs
      // nothing, takes no calls and never provisions its device.
      target.liveFailures += 1;
      const delay = Math.min(
        LIVE_RETRY_MAX_MS,
        LIVE_RETRY_FIRST_MS * 2 ** (target.liveFailures - 1),
      );
      if (target.liveRetry !== null) clearTimeout(target.liveRetry);
      target.liveRetry = setTimeout(() => {
        target.liveRetry = null;
        if (current === target && !target.live) followLive();
      }, delay);
    }
    return;
  }
  if (current !== target) return;
  target.live = true;
  // Live another way (an auth change asked again): the armed retry has nothing to do.
  if (target.liveRetry !== null) {
    clearTimeout(target.liveRetry);
    target.liveRetry = null;
  }
  if (lastError?.userId === target.userId) lastError = null;
  notify();
}

const LIVE_RETRY_FIRST_MS = 2_000;
const LIVE_RETRY_MAX_MS = 60_000;

/**
 * Start following `authStore`. Idempotent and never undone: the lifecycle
 * belongs to the process, so there is no component whose unmount should stop
 * it.
 */
export function startInfraLifecycle(): void {
  if (started) return;
  started = true;
  const onAuth = (state: AuthState) => {
    follow(signedInUser(state));
    followLive();
  };
  authStore.subscribe(onAuth);
  onAuth(authStore.getState());
}

/**
 * Whether the app in this process has an infra, or has asked for one: promoted,
 * being built, or wanted. A headless run never starts beside it — the app's stack
 * does everything the run would.
 */
export function appOwnsInfra(): boolean {
  return current !== null || wanted !== null;
}

/**
 * The app's own stack and where it stands, for work that runs beside the app and
 * must go through its stack rather than build one (the deposit push with the app
 * behind, `runHeadlessMailboxPull`): `none` while nothing is built (or it is
 * being retired), `not-live` while it is built and the account has not gone
 * live, `live` with the account it is for.
 */
export function appInfraState():
  | { state: "none"; wanted: boolean }
  | { state: "not-live"; userId: string }
  | { state: "live"; userId: string; infra: LocalFirstInfra } {
  if (!current || current.userId === retiring) return { state: "none", wanted: wanted !== null };
  if (!current.live) return { state: "not-live", userId: current.userId };
  return { state: "live", userId: current.userId, infra: current.infra };
}

/** What `runWithTemporaryInfra` hands the work about the app it shares the process with. */
export interface TemporaryInfraApp {
  /** The app asked for an infra of its own while this one was held. */
  wantsInfra: () => boolean;
  /** Settles when the app asks for one. Stays pending until then. */
  whenWanted: () => Promise<void>;
  /** Stop listening for `whenWanted` (the work no longer waits on it). */
  release: () => void;
}

type TemporaryInfraResult<T> = { ran: false; why: "app_running" } | { ran: true; value: T };

/**
 * An infra for `userId` built for one piece of work and torn down after it, with
 * no UI in the process (the headless prekey look).
 *
 * The same builder as a cold start (`buildInfraForUser`), the same `goLive`, and
 * the normal `shutdown` at the end — but never PROMOTED: it is not the singleton,
 * nothing renders from it, and `readiness` does not move. It runs ON THE CHAIN, so
 * the app starting meanwhile queues its own build behind it and two stacks for one
 * account are never open at once; the work is told when the app asks
 * (`TemporaryInfraApp`) so it can let go instead of making the app wait for the
 * network. Refused (`app_running`) when the app already has or wants an infra.
 *
 * The caller has checked that `userId` is the account `authStore` holds
 * authenticated: only an authenticated account goes live, as in `goLiveIfWanted`.
 * A failure of the build, of going live or of the work rejects to the caller after
 * the stack is down; a failing shutdown is named and does not replace it.
 */
export function runWithTemporaryInfra<T>(
  userId: string,
  work: (infra: LocalFirstInfra, app: TemporaryInfraApp) => Promise<T>,
  // How the stack goes live: the whole start, or a push wake's (`goLive("wake")`),
  // whose work ends the wake profile itself once it has posted.
  profile: LiveProfile = "full",
): Promise<TemporaryInfraResult<T>> {
  const run = chain.then(async (): Promise<TemporaryInfraResult<T>> => {
    // Decided on the chain, not before it: the app may have asked while this
    // waited its turn.
    if (appOwnsInfra()) return { ran: false, why: "app_running" };
    const state = authStore.getState();
    if (state.status !== "authenticated" || state.userId !== userId) {
      throw new Error(
        `[infraLifecycle] a temporary infra is built for the authenticated account only (status=${state.status})`,
      );
    }
    let wantedByApp = false;
    let resolveWanted!: () => void;
    const whenWanted = new Promise<void>(resolve => {
      resolveWanted = () => {
        wantedByApp = true;
        resolve();
      };
    });
    appWantWaiters.add(resolveWanted);
    const app: TemporaryInfraApp = {
      wantsInfra: () => wantedByApp,
      whenWanted: () => whenWanted,
      release: () => {
        appWantWaiters.delete(resolveWanted);
      },
    };
    const built = await buildInfraForUser(userId);
    try {
      // No call manager runs on this stack: its call frames are judged here, never held for a
      // sink that will not come. Before goLive, whose wakes may start a pull.
      built.callInbox.serveHeadless(headlessCallJudgeFor(built, userId));
      await built.goLive(profile);
      return { ran: true, value: await work(built, app) };
    } finally {
      app.release();
      try {
        await built.shutdown();
      } catch (err) {
        teardownLog.warn("lifecycle.temporary_infra_shutdown_failed", {
          userId,
          error: String(err),
        });
      }
    }
  });
  // The chain goes on whatever this run came to; the caller hears the failure.
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * The infra of `userId` once its build finished, or that build's own failure (the
 * signup steps waited on a 10 s poll, and a first build that took 9.5 s on a phone failed
 * the step). Bounded by the build itself, whose steps are bounded (`db.open_stalled`,
 * `LANE_TURN_BOUND_MS`), never by a timer of its own.
 */
export function infraWhenReady(userId: string): Promise<LocalFirstInfra> {
  return new Promise<LocalFirstInfra>((resolve, reject) => {
    let off: () => void = () => undefined;
    const settled = (): boolean => {
      if (current && current.userId === userId && current.userId !== retiring) {
        off();
        resolve(current.infra);
        return true;
      }
      if (lastError && lastError.userId === userId) {
        off();
        reject(lastError.error);
        return true;
      }
      return false;
    };
    if (settled()) return;
    off = subscribeInfraReadiness(() => {
      settled();
    });
  });
}

export function getInfraReadiness(): InfraReadiness {
  return snapshot;
}

/**
 * The running stack of `userId` found its database refused AFTER the open: the history
 * key that was there at the open is gone or wrong at an unlock (`historyDrain.ts`). Said as the open's own refusal (`DbKeyError`), so the gate draws
 * the same screen (`DatabaseRefusedScreen`: remove the account and add it again).
 */
export function refuseOpenInfra(userId: string, error: Error): void {
  lastError = { userId, error };
  notify();
}

export function subscribeInfraReadiness(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

// -----------------------------------------------------------------------------
// Build
// -----------------------------------------------------------------------------

async function buildInfraForUser(userId: string): Promise<LocalFirstInfra> {
  // The JWT is stored on the SDK's HttpClient (set by Auth.signIn after the
  // wallet-signature challenge). authStore doesn't carry it. Polls briefly
  // when null so boot-time RPCs that race the auth flow wait instead of
  // failing AUTH_REQUIRED permanently.
  const { getAuthToken } = await import("@/auth/getAuthToken");

  // The rpc-router socket is authenticated by the session's JWT alone, which
  // WsRpcClient appends as `?jwt=` on every connect (Orama 0.3 takes no key).
  const built = await createLocalFirstInfra({
    ws: {
      url: `${ENV.GATEWAY_URL.replace(/^http/, "ws")}/v1/functions/rpc-router/ws`,
      appBuild: runningApp(),
    },
    getAuthToken,
    currentUserId: userId,
  });
  // The wake's timeline (`wakeMark`); before `goLive`, which binds and connects.
  wakeMark("stack_built");
  return built;
}

/**
 * The build the native binary reports (CFBundleVersion / versionCode — what
 * device attestation proves) and its platform, for the router's minimum-build
 * gate. A binary that reports none is a broken build, said so.
 */
function runningApp(): { build: string; platform: string } {
  const build = Application.nativeBuildVersion;
  if (!build) throw new Error("the app reports no native build version");
  return { build, platform: Platform.OS };
}
