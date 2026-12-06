import { useCallback, useRef } from "react";

/**
 * useSingleFlight — drop re-entrant invocations of an async action while a prior
 * one is still in flight.
 *
 * The guard is a SYNCHRONOUS ref, NOT React state, on purpose: it must block a
 * rapid double/triple tap even when the JS thread is busy between the taps and
 * the next render. The classic failure it prevents: the user taps Send, the
 * thread blocks ~1s (encryption + a slow read), the user taps 2–3 more times,
 * the queued tap events all run with the same (not-yet-cleared) input → 3 copies
 * of the message. A `useState`-based "isSending" flag does NOT help here because
 * the state update hasn't committed yet when the queued taps run.
 *
 * The ref clears when the action settles (resolve OR reject). Re-entrant calls in
 * that window are dropped (returning false), not queued — which is correct for a
 * burst of accidental taps: during the blocked window the UI is frozen, so the
 * user cannot have produced new content to send.
 *
 * Reuse across every fire-once-per-intent action (send, open-chat, accept-call,
 * etc.) instead of scattering bespoke refs.
 *
 * @returns a stable runner `(action) => Promise<boolean>` — resolves true if the
 * action ran, false if it was dropped as a re-entrant call.
 */
export function useSingleFlight(): (action: () => unknown | Promise<unknown>) => Promise<boolean> {
  const inFlightRef = useRef(false);

  return useCallback(async (action: () => unknown | Promise<unknown>): Promise<boolean> => {
    if (inFlightRef.current) return false;
    inFlightRef.current = true;
    try {
      await action();
      return true;
    } finally {
      inFlightRef.current = false;
    }
  }, []);
}
