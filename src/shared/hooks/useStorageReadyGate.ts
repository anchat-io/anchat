/**
 * useStorageReadyGate — self-heal trigger for storage (IPFS) reads.
 *
 * WHY. Every storage download goes through `getClient()`, which THROWS until the
 * ConnectionLayer has finished its first `initialize()`, and 401s until the user
 * JWT is minted. A cold-start-from-push deep-link opens the chat immediately on
 * BOTH platforms (the iOS-only SDK warm-up wait is gone; it was never
 * a correctness gate — it just hid the race behind a spinner), so the first
 * attachment download races that bootstrap and fails. A render path that latches
 * the failure as permanent then shows a broken attachment until the app is
 * force-killed. THIS hook is the actual correctness mechanism for that race.
 *
 * This hook exposes the SDK-ready signal so a render path can (a) not attempt a
 * download before the client exists, and (b) RE-ATTEMPT once it does:
 *   - `ready` flips true when the client is initialized (safe to read storage).
 *   - `readyEpoch` increments on first init and on every transition of the app's
 *     RPC socket into `connected` (`onConnectionRestored`: the one fact "the
 *     transport is back", shared with the collage). A load effect that lists it
 *     in its deps re-runs, and a component that latched a transient error can
 *     clear it, the moment connectivity is (re)established.
 *
 * No gateway polling, no silent fallback: a transient failure self-heals instead
 * of latching. This is the read-path analogue of the outbox's write-path retry.
 *
 * Implementation note: the storage SDK's `ConnectionLayer` never leaves
 * "connected" after its first `initialize()` (nothing sets another state), so its
 * `state_changed` cannot tell an outage from a live link: a Wi-Fi off/on left the
 * bubbles waiting until the chat was re-opened. Readiness
 * (the client exists) comes from its `"initialized"` event; the reconnect comes
 * from the RPC socket. Both are event-driven, no polling.
 */

import { useEffect, useRef, useState } from "react";
import { getConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";
import { isClientReady } from "@/infrastructure/sdk/client";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { onConnectionRestored } from "@/shared/connectionRestored";

interface StorageReadyGate {
  /** True once the SDK client exists — safe to issue a storage read. */
  ready: boolean;
  /** Increments on first init and on every reconnect of the RPC socket. */
  readyEpoch: number;
}

export function useStorageReadyGate(): StorageReadyGate {
  const [ready, setReady] = useState<boolean>(() => isClientReady());
  const [readyEpoch, setReadyEpoch] = useState<number>(0);
  const wasReady = useRef<boolean>(ready);
  const infra = useInfra();

  useEffect(() => {
    let cancelled = false;

    const apply = (nowReady: boolean) => {
      if (cancelled) return;
      setReady(nowReady);
      // Count only OFF→ON transitions so a load effect re-runs exactly when the
      // client first exists.
      if (nowReady && !wasReady.current) setReadyEpoch(e => e + 1);
      wasReady.current = nowReady;
    };

    const conn = getConnectionLayer();

    // First cold-boot readiness — ConnectionLayer emits "initialized" once the
    // client exists (and again after a logout→login).
    const onInit = () => apply(true);
    conn.on("initialized", onInit);

    // Close the mount/init race: if the client became ready between the initial
    // render and this subscription, the "initialized" event already fired and was
    // missed — re-check synchronously so we don't stay falsely not-ready.
    if (isClientReady()) apply(true);

    return () => {
      cancelled = true;
      conn.off("initialized", onInit);
    };
  }, []);

  // The transport coming back: every waiting load re-arms on this, once.
  useEffect(() => {
    if (!infra) return;
    return onConnectionRestored(infra.rpc, () => setReadyEpoch(e => e + 1));
  }, [infra]);

  return { ready, readyEpoch };
}
