/**
 * The module-level reference to the signed-in account's infra, and who hears it
 * change. Lives apart from `CompositionRoot` (which re-exports all of it, so
 * nothing imports from here but the root and the specs) because the root pulls
 * in the whole native graph and this does not: the reference and its listeners
 * are the part a spec of the render path can run for real.
 *
 * Set by `infraLifecycle` once an infra is built and cleared once it is torn
 * down. Between those two, and before the first, there is none.
 */

import type { LocalFirstInfra } from "./CompositionRoot";

let _infra: LocalFirstInfra | null = null;
const _infraListeners = new Set<() => void>();

/**
 * Get the global infra. Throws if `setLocalFirstInfra` hasn't been called yet.
 * For event handlers and async work, which must fail loudly without an infra. A
 * render or an effect reads it through `useInfra()` instead: a throw
 * out of either is a red error on the screen.
 */
export function getLocalFirstInfra(): LocalFirstInfra {
  if (!_infra) {
    throw new Error(
      "[CompositionRoot] infra not initialized — call setLocalFirstInfra() during app bootstrap",
    );
  }
  return _infra;
}

/**
 * Non-throwing variant. Returns null when infra hasn't been bootstrapped yet
 * OR has been torn down (e.g. during vanish / logout). Use this in cleanup
 * callbacks that may fire after the user is gone, where throwing would crash
 * the unmount cycle.
 */
export function tryGetLocalFirstInfra(): LocalFirstInfra | null {
  return _infra;
}

/**
 * Subscribe to changes of the global infra reference. Returns the unsubscribe
 * function. Used by React hooks to react when the infra is built/replaced/torn
 * down — `useLocalFirstBootstrap` runs async, and hooks mounted before it
 * finishes need a way to wake up once the infra arrives. The legacy pattern of
 * calling `getLocalFirstInfra()` once in a useEffect and bailing on throw left
 * those hooks permanently unsubscribed (race observed on fresh signup: the
 * MessageRequestsProvider mounted under BootstrapProvider's
 * `dbReady` gate, which checks ConnectionLayer init only — NOT the per-user
 * infra — so hooks tried to read `_infra` while it was still null).
 */
export function subscribeInfraChange(cb: () => void): () => void {
  _infraListeners.add(cb);
  return () => {
    _infraListeners.delete(cb);
  };
}

export function setLocalFirstInfra(infra: LocalFirstInfra | null): void {
  _infra = infra;
  // Snapshot listeners so a callback that unsubscribes itself mid-dispatch
  // doesn't break iteration. Each callback is isolated — one throwing
  // listener must not block the others.
  for (const cb of Array.from(_infraListeners)) {
    try {
      cb();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[CompositionRoot] infra listener threw", err);
    }
  }
}
