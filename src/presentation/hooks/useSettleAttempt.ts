/**
 * The identity bootstrap's settle, asked by the cover while this device is still being placed: nothing decided yet (`unknown`), or listed with its join or recovery not settled
 * here (`beginning`) — `stillSettling`.
 *
 * The bootstrap runs once per launch on its own, and a run that failed (no network at that
 * moment) is not run again — so the cover asks it itself, joining the run already in flight,
 * and reads the standing fresh after it: still settling means the run failed, said by name with
 * a way to try again. Never a spinner with no way out: past `SETTLE_SLOW_MS` the cover says it
 * takes longer than usual and offers the way off.
 *
 * Mounted ONCE, in the always-mounted gate: the arrival screen and "Setting up your account…"
 * read the same attempt, so nothing runs twice when one gives way to the other.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import { stillSettling } from "@/infrastructure/crypto/admissionCover";
import { logger } from "@/infrastructure/logger";
import type { SettleState } from "@/shared/arrivalView";
import { authStore } from "@/state/stores/authStore";

/** How long settling runs before the cover says so and offers the way off. */
export const SETTLE_SLOW_MS = 15_000;

export function useSettleAttempt(active: boolean): SettleState & { retry: () => void } {
  const [phase, setPhase] = useState<SettleState["phase"]>("idle");
  const [slow, setSlow] = useState(false);
  // Each attempt's own number: an answer from an attempt that is no longer the current one (the
  // cover went, or Try again started another) changes nothing.
  const generation = useRef(0);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stop = useCallback(() => {
    generation.current += 1;
    if (slowTimer.current) clearTimeout(slowTimer.current);
    slowTimer.current = null;
  }, []);

  const attempt = useCallback(() => {
    stop();
    const mine = generation.current;
    setPhase("running");
    setSlow(false);
    slowTimer.current = setTimeout(() => {
      if (generation.current === mine) setSlow(true);
    }, SETTLE_SLOW_MS);
    const run = async (): Promise<boolean> => {
      const { userId, rootId } = authStore.getState();
      if (!userId || !rootId) return false;
      const { bootstrapDeviceIdentityV2 } = await import(
        "@/data/crypto/v2/bootstrapDeviceIdentity"
      );
      // Joins the launch's own run when it is still going.
      await bootstrapDeviceIdentityV2(userId, rootId);
      const { tryGetLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
      const infra = tryGetLocalFirstInfra();
      if (!infra) return false;
      // Read fresh, as a job of the stack: the run wrote this device's standing, and the cover
      // moves by itself when it is known. Still settling means the run failed.
      // MUTATION: only `unknown` read as a failure — a listed device whose run failed before it
      // settled spins with no way on.
      return stillSettling(await infra.refreshDeviceStanding());
    };
    run().then(
      failed => {
        if (failed && generation.current === mine) setPhase("failed");
      },
      err => {
        logger.warn("deviceAdmission.setup_attempt_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        if (generation.current === mine) setPhase("failed");
      },
    );
  }, [stop]);

  useEffect(() => {
    if (!active) {
      stop();
      setPhase("idle");
      setSlow(false);
      return;
    }
    attempt();
    return stop;
  }, [active, attempt, stop]);

  return { phase, slow, retry: attempt };
}

/**
 * Whether `active` has held for `afterMs` without a break: the arrival's waits on its other device
 * (`arrivalWaitsOnOther`) offer the way off past `SETTLE_SLOW_MS`, as a settle does. Resets when
 * `active` drops.
 */
export function useSlowAfter(active: boolean, afterMs: number): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!active) return;
    const timer = setTimeout(() => setSlow(true), afterMs);
    return () => clearTimeout(timer);
  }, [active, afterMs]);
  return slow;
}
