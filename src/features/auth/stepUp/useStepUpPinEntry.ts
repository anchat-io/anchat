/**
 * One PIN entry, for both places that ask the App Lock PIN outside the lock
 * screen: the step-up prompt and the App Lock settings gate. The
 * entry, its outcome and the lockout the pad draws live here once, so the two
 * pads cannot disagree about a wrong PIN, a lockout or a check that could not run.
 *
 * What the pad draws comes from `useStepUpLockout` (an instant and the clock);
 * what an entry decides comes from `checkStepUpPin` (which asks `verifyPin`, the
 * only judge). The caller supplies what a pass and a destruct mean to it.
 */
import { useCallback, useRef, useState } from "react";
import type { DestructAction } from "@/features/auth/appLock/types";
import { formatUserError, pinCheckFailed } from "@/shared/errorMessages";
import { logger } from "@/infrastructure/logger";
import { checkStepUpPin } from "./stepUpPin";
import { useStepUpLockout, type StepUpLockout } from "./useStepUpLockout";

export interface StepUpPinEntryOptions {
  rootId: string;
  /** The PIN matched. */
  onOk: () => void;
  /** The failed-attempts threshold was reached: the caller runs `action`. */
  onDestruct: (action: DestructAction) => void;
  /**
   * The check threw something `checkStepUpPin` does not name (it names a store
   * that would not read as `unreadable`). Without this the pad shows the
   * unreadable state; the caller may instead end the whole prompt.
   */
  onUnexpected?: (err: unknown) => void;
}

export interface StepUpPinEntry {
  lockout: StepUpLockout;
  /** The line under the title: the wrong-PIN line, or the unreadable message. */
  line: string;
  shake: boolean;
  clearShake: () => void;
  checking: boolean;
  onComplete: (pin: string) => Promise<void>;
}

export function useStepUpPinEntry(opts: StepUpPinEntryOptions): StepUpPinEntry {
  const { rootId } = opts;
  const [message, setMessage] = useState<string | null>(null);
  const [shake, setShake] = useState(false);
  const [checking, setChecking] = useState(false);
  const lockout = useStepUpLockout(rootId);
  const { setFromEntry, markUnreadable } = lockout;
  // The latest callbacks, read at the moment an entry settles, so a caller that
  // passes fresh closures does not change `onComplete` under the pad.
  const latest = useRef(opts);
  latest.current = opts;

  const onComplete = useCallback(
    async (pin: string): Promise<void> => {
      setChecking(true);
      try {
        const outcome = await checkStepUpPin(rootId, pin);
        setChecking(false);
        switch (outcome.kind) {
          case "ok":
            latest.current.onOk();
            return;
          case "retry":
            // The lockout this attempt started is shown at once.
            setMessage(outcome.message);
            setFromEntry(outcome.retryAt);
            setShake(true);
            return;
          case "lockedOut":
            // Refused by a lockout already running: not a wrong PIN, so the
            // wrong-PIN line keeps what it said.
            setFromEntry(outcome.retryAt);
            setShake(true);
            return;
          case "unreadable":
            // The check could not run: not a wrong PIN, and nothing passed.
            markUnreadable();
            setShake(true);
            return;
          case "destruct":
            latest.current.onDestruct(outcome.action);
            return;
        }
      } catch (err) {
        logger.error("stepUp.pin_check_failed", {
          err: err instanceof Error ? err.message : String(err),
        });
        setChecking(false);
        if (latest.current.onUnexpected) latest.current.onUnexpected(err);
        else markUnreadable();
      }
    },
    [rootId, setFromEntry, markUnreadable],
  );

  const clearShake = useCallback(() => setShake(false), []);

  return {
    lockout,
    line: lockout.unreadable ? formatUserError(pinCheckFailed) : (message ?? ""),
    shake,
    clearShake,
    checking,
    onComplete,
  };
}
