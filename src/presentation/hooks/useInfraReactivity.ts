/**
 * useInfraTick — React reactivity around the module-level local-first infra.
 *
 * Why: `getLocalFirstInfra()` throws when called before `setLocalFirstInfra()`
 * runs in `useLocalFirstBootstrap`. Hooks that try to subscribe to
 * `infra.emitter` at mount time race against the async infra build and
 * permanently bail when they lose the race. Their useEffect deps (typically
 * `[userId]`) don't change when infra finally arrives, so they never re-run.
 *
 * Bug observed: on fresh signup, `MessageRequestsProvider`
 * mounted under `BootstrapProvider`'s `dbReady` gate — which only
 * checks ConnectionLayer init, NOT the per-user infra. The hook's useEffect
 * fired, called `getLocalFirstInfra()`, caught the throw, returned, and
 * never re-subscribed. The user's sent DM request appeared in the local DB
 * but the live UI never re-rendered until a full app restart.
 *
 * Fix shape: subscribe to `subscribeInfraChange` and bump a counter on every
 * `setLocalFirstInfra` call. Hooks include the returned tick in their effect
 * deps so they re-run when the infra arrives (or is replaced on user switch).
 *
 * `useInfraTick` is the legacy form of this and is kept for the hooks that still
 * use it (try/catch around `getLocalFirstInfra()` in an effect, `infraTick` in
 * its deps). New code, and any hook touched, reads the infra with `useInfra()`
 * below.
 */

import { useEffect, useState, useSyncExternalStore } from "react";
import {
  subscribeInfraChange,
  tryGetLocalFirstInfra,
  type LocalFirstInfra,
} from "@/infrastructure/CompositionRoot";

export function useInfraTick(): number {
  const [tick, setTick] = useState(() => (tryGetLocalFirstInfra() ? 1 : 0));
  useEffect(() => {
    return subscribeInfraChange(() => setTick(t => t + 1));
  }, []);
  return tick;
}

/**
 * The account's infra, or null while there is none: before it is built, and once
 * it is torn down.
 *
 * How a component or hook reads the infra in a render or an effect.
 * `getLocalFirstInfra()` throws without one, and a throw out of either is a red
 * error on the screen. With `useInfra()` the screen draws its empty state while
 * this is null, does nothing, wakes when an infra arrives and goes quiet when it
 * leaves. Event handlers and async work already running keep the infra they were
 * handed.
 *
 * Returns the infra itself rather than a counter, so an effect that lists it in
 * its dependencies re-runs for exactly the infra it read, and its cleanup runs
 * for the infra it subscribed to.
 *
 * Not every reader has migrated: the legacy files listed in
 * `tests/specs/infra-render-read.test.ts` (LEGACY_GUARDED_EFFECT_READS) still
 * read it in a `try` inside an effect. That list is frozen and can only shrink.
 * The spec fails on any other render or effect read.
 */
export function useInfra(): LocalFirstInfra | null {
  return useSyncExternalStore(subscribeInfraChange, tryGetLocalFirstInfra, tryGetLocalFirstInfra);
}
