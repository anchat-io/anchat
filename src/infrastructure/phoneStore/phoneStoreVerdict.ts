/**
 * Whether the phone store can be used in this process: one verdict, fed by the open the bundle
 * starts (`warm.ts`), and read by what must not run over a store that is not open: the app's tree
 * (`PhoneStoreGate`), what the tree starts at launch (`onPhoneStoreOpen`, `afterPhoneStoreOpen`)
 * and the headless tasks (`phoneStoreUsable`).
 *
 *   - `opening`: the first open has not settled yet;
 *   - `open`: the store opened. It stays so for the life of the process: the connection is held,
 *     and nothing turns an open store into one that is not;
 *   - `waits`: the open failed for a reason that may pass later. `forUnlock` when it is the phone
 *     not unlocked since it started; any other (a stall, the carry-over, the file or the disk)
 *     is a failure the gate says after a while (`PhoneStoreGate`). Opened again with the restore's
 *     backoff, the foreground or the phone's unlock ending each wait at once;
 *   - `refused`: the open failed for a reason no retry passes (`NEVER_PASSES`). Not opened again:
 *     the key behind it is gone, wrong or malformed, or the build cannot key the store. Only the
 *     person's reset changes it (`recheckPhoneStore`, after `resetUnopenable`).
 *
 * The verdict opens nothing of its own beyond the store's single-flight open (`ready`), and deletes
 * nothing: the store's rules (a failed open not remembered, the reset's order, the kept-key marks)
 * are the engine's, unchanged.
 */
import { logger } from "@/infrastructure/logger";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { foregroundNap, nextRetryWait, RETRY_FIRST_MS } from "@/shared/foregroundNap";
import { isKeychainLockError } from "@/shared/keychain/keychainLock";
import { onPhoneUnlock } from "@/shared/phoneUnlock";

import { errorCode, NEVER_PASSES } from "./phoneStoreEngine";

export type PhoneStoreVerdict =
  | { kind: "opening" }
  | { kind: "open" }
  /** May pass later; `forUnlock`: the phone not unlocked since it started. */
  | { kind: "waits"; code: string; forUnlock: boolean }
  /** Never passes as the store stands (one of `NEVER_PASSES`). */
  | { kind: "refused"; code: string };

/**
 * The longest a headless task waits for an open still under way (`phoneStoreUsable`): the reset's
 * bound (15 s). A healthy cold open takes about 3 s on a phone (the key read alone up to 3 s after
 * an update), and a task waits for it as it did before: the bound only ends the wait on an open
 * that never settles. A task with less of its budget left passes its own (`registerHeadlessTasks`).
 */
export const PHONE_STORE_USABLE_BOUND_MS = 15_000;

export interface PhoneStoreVerdictDeps {
  /** The store's open: resolves once it is open, throws what the open threw. */
  ready: () => Promise<void>;
  /** The wait between two opens of a store that `waits`; answers whether something woke it. */
  nap: (ms: number) => Promise<boolean>;
}

export interface PhoneStoreVerdictSource {
  get(): PhoneStoreVerdict;
  subscribe(listener: () => void): () => void;
  /** Starts the verdict from the store's open; once per process, later calls do nothing. */
  start(): void;
  /** Opens again and answers the verdict it came to: after the person's reset. */
  recheck(): Promise<PhoneStoreVerdict>;
  /**
   * Whether the store is open. A verdict still `opening`, or one that `waits` (an open is started
   * now, or the one under way joined), is waited for at most `boundMs`.
   */
  usable(boundMs: number): Promise<boolean>;
  /** Runs `run` once the store is open: at once when it is, else at the verdict's `open`. */
  onOpen(run: () => void): () => void;
}

export function createPhoneStoreVerdict(deps: PhoneStoreVerdictDeps): PhoneStoreVerdictSource {
  let verdict: PhoneStoreVerdict = { kind: "opening" };
  let started = false;
  /** The open under way, joined by whoever asks meanwhile. */
  let inFlight: Promise<PhoneStoreVerdict> | null = null;
  /** The retries of a store that waits, while they run. */
  let retrying: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  /** What runs at the open, in the order it was asked for. */
  const atOpen: Array<() => void> = [];

  function publish(next: PhoneStoreVerdict): void {
    // MUTATION: an open store turned back — the app's tree unmounted over a store that is open.
    if (verdict.kind === "open") return;
    const code = "code" in next ? next.code : null;
    const forUnlock = next.kind === "waits" ? next.forUnlock : null;
    if (
      next.kind === verdict.kind &&
      code === ("code" in verdict ? verdict.code : null) &&
      forUnlock === (verdict.kind === "waits" ? verdict.forUnlock : null)
    ) {
      return;
    }
    verdict = next;
    logger.info("phone_store.verdict", { kind: next.kind, code });
    if (next.kind === "open") {
      // Synchronously, in the order asked, before anything re-renders over the open store.
      for (const run of atOpen.splice(0)) {
        try {
          run();
        } catch (err) {
          logger.warn("phone_store.at_open_failed", {
            error: err instanceof Error ? err.name : "unknown",
          });
        }
      }
    }
    for (const listener of [...listeners]) listener();
  }

  async function attempt(): Promise<PhoneStoreVerdict> {
    try {
      await deps.ready();
      publish({ kind: "open" });
    } catch (err) {
      const code = errorCode(err);
      // MUTATION: a refusal retried — an open against a lost key every 30 s, for ever.
      publish(
        NEVER_PASSES.has(code)
          ? { kind: "refused", code }
          : { kind: "waits", code, forUnlock: isKeychainLockError(err) },
      );
    }
    return verdict;
  }

  /** An open now; `join`: the one under way instead, when there is one. */
  function openNow(join: boolean): Promise<PhoneStoreVerdict> {
    if (join && inFlight) return inFlight;
    const run = attempt().finally(() => {
      if (inFlight === run) inFlight = null;
    });
    inFlight = run;
    return run;
  }

  function retryWhileWaiting(): void {
    if (retrying) return;
    retrying = (async () => {
      let wait = RETRY_FIRST_MS;
      while (verdict.kind === "waits") {
        // Woken by the foreground or the unlock: opened at once, and the backoff starts over.
        wait = nextRetryWait(wait, await deps.nap(wait));
        // A recheck or a task's open may have settled it while this waited.
        if (verdict.kind !== "waits") break;
        await openNow(true);
      }
    })().finally(() => {
      retrying = null;
    });
  }

  async function recheck(): Promise<PhoneStoreVerdict> {
    // Its own open, never one that started before the reset it follows.
    const now = await openNow(false);
    if (now.kind === "waits") retryWhileWaiting();
    return now;
  }

  /** `work`, or nothing at `boundMs`; the timer goes with whichever comes first. */
  function within(work: Promise<unknown>, boundMs: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, boundMs);
      void work.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        () => {
          clearTimeout(timer);
          resolve();
        },
      );
    });
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function start(): void {
    if (started) return;
    started = true;
    void recheck();
  }

  function onOpen(run: () => void): () => void {
    // No microtask added: the store's lane takes the run's reads in the caller's order.
    if (verdict.kind === "open") {
      run();
      return () => undefined;
    }
    // MUTATION: run at once whatever the verdict — the launch's reads meet the open's failure.
    let entry: (() => void) | null = () => run();
    atOpen.push(entry);
    return () => {
      if (!entry) return;
      const at = atOpen.indexOf(entry);
      if (at >= 0) atOpen.splice(at, 1);
      entry = null;
    };
  }

  const get = (): PhoneStoreVerdict => verdict;

  return {
    get,
    subscribe,
    start,
    recheck,
    onOpen,
    usable: async boundMs => {
      start();
      if (verdict.kind === "open" || verdict.kind === "refused") return verdict.kind === "open";
      // MUTATION: a store that waits answered at once — a task woken just after the unlock
      //   gives up on a store that opens now.
      const open = verdict.kind === "waits" ? openNow(true) : inFlight;
      // MUTATION: no bound — a task waits out its budget on an open that never settles.
      if (open) await within(open, boundMs);
      // Read again: the open has settled it, or the bound passed.
      return get().kind === "open";
    },
  };
}

const app = createPhoneStoreVerdict({
  ready: () => phoneStorage.ready(),
  // The foreground or the phone's unlock ends a wait at once.
  nap: ms => foregroundNap(ms, [onPhoneUnlock]),
});

/** The verdict now; synchronous (the gate's first render reads it). */
export const getPhoneStoreVerdict = (): PhoneStoreVerdict => app.get();
export const subscribePhoneStoreVerdict = (listener: () => void): (() => void) =>
  app.subscribe(listener);
/** Started by `warm.ts` from the open it starts; once per process. */
export const startPhoneStoreVerdict = (): void => app.start();
/** After the person's reset: the store opened again, and the verdict it came to. */
export const recheckPhoneStore = (): Promise<PhoneStoreVerdict> => app.recheck();
/**
 * Whether a headless task may use the store: true only once it is open. An open still under way,
 * or one started now for a store that waits, is waited for at most `boundMs`; past it the store
 * counts as not usable.
 */
export const phoneStoreUsable = (boundMs: number = PHONE_STORE_USABLE_BOUND_MS): Promise<boolean> =>
  app.usable(boundMs);

/**
 * Runs `run` once the store is open: synchronously when it is already, else synchronously inside
 * the verdict's `open`, in the order asked. Never on `refused` or `waits`; a removed one never
 * runs. Answers its removal (an effect's cleanup). For what reads the store at launch and either
 * throws into React or holds a once-per-process flag (`AuthProvider`, `LaunchUpkeep`).
 */
export const onPhoneStoreOpen = (run: () => void): (() => void) => app.onOpen(run);

/**
 * `run`'s answer, started once the store is open (`onPhoneStoreOpen`): at once when it is. Its
 * result and its rejection pass through. A store that never opens leaves it waiting.
 */
export function afterPhoneStoreOpen<T>(run: () => Promise<T>): Promise<T> {
  if (app.get().kind === "open") return run();
  return new Promise<T>((resolve, reject) => {
    app.onOpen(() => {
      try {
        run().then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  });
}
