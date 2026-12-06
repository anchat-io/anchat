/**
 * Finish setting up an account whose recovery words were confirmed but whose
 * record of them this phone lost.
 *
 * Genesis commits only to a recovery key this device recorded itself, never
 * to the one the server reports. With no record left, the words the owner
 * wrote down open the vault — which proves the key inside is theirs — and
 * setup continues from there. Wrong words and the server's 10-second throttle
 * behave exactly as in a recovery.
 */

import React, { useCallback, useEffect, useState } from "react";

import { logger } from "@/infrastructure/logger";
import { useGenesisWords } from "@/presentation/hooks/useDeviceAdmission";
import {
  RecoveryThrottledError,
  RecoveryWordsWrongError,
} from "@/core/use-cases/deviceAdmission/recovery";
import { acquireScreenCaptureBlock, releaseScreenCaptureBlock } from "@/features/screenshotBlock";
import {
  formatUserError,
  humanizeAdmissionError,
  recoveryThrottled,
  recoveryWordsWrong,
} from "@/shared/errorMessages";
import { useNow } from "../time";
import {
  AdmissionBody,
  AdmissionButton,
  AdmissionScreen,
  AdmissionWorking,
} from "./AdmissionScreen";
import { REMOVE_ACCOUNT_LABEL } from "./LeaveAccount";
import {
  RecoveryWordInputs,
  completeRecoveryWords,
  emptyRecoveryWords,
} from "./RecoveryWordInputs";

const CAPTURE_OWNER = "recovery-words-proof";

export function RecoveryWordsProof({
  onSignOut,
  signingOut,
}: {
  onSignOut: () => void;
  signingOut: boolean;
}) {
  const { prove } = useGenesisWords();
  const [words, setWords] = useState<string[]>(emptyRecoveryWords);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [throttledUntil, setThrottledUntil] = useState<number | null>(null);
  const now = useNow(1_000, throttledUntil !== null);
  const throttleLeft =
    throttledUntil !== null ? Math.max(0, Math.ceil((throttledUntil - now) / 1000)) : 0;

  useEffect(() => {
    if (throttledUntil !== null && throttleLeft === 0) setThrottledUntil(null);
  }, [throttledUntil, throttleLeft]);

  // The words are on screen for as long as this screen is.
  useEffect(() => {
    acquireScreenCaptureBlock(CAPTURE_OWNER);
    return () => releaseScreenCaptureBlock(CAPTURE_OWNER);
  }, []);

  const complete = completeRecoveryWords(words);

  const submit = useCallback(async () => {
    const entered = completeRecoveryWords(words);
    if (!entered || throttledUntil !== null) return;
    setProblem(null);
    setChecking(true);
    try {
      await prove(entered);
    } catch (err) {
      if (err instanceof RecoveryWordsWrongError) {
        setProblem(recoveryWordsWrong.message);
      } else if (err instanceof RecoveryThrottledError) {
        setThrottledUntil(Date.now() + err.retryAfterMs);
      } else {
        logger.warn("admission.genesis_proof_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        setProblem(
          formatUserError(
            humanizeAdmissionError(
              err,
              "ADM-012",
              "Couldn't check your recovery words. Try again.",
            ),
          ),
        );
      }
      setChecking(false);
    }
  }, [words, throttledUntil, prove]);

  if (checking) {
    return (
      <AdmissionScreen title="Finishing setup">
        <AdmissionWorking label="Checking your recovery words — this takes a few seconds" />
      </AdmissionScreen>
    );
  }

  return (
    <AdmissionScreen title="Enter your recovery words">
      <AdmissionBody>
        Your account&apos;s 6 recovery words were saved, but this phone lost track of them before
        setup finished. Enter them to finish — not your 12-word recovery phrase.
      </AdmissionBody>
      <RecoveryWordInputs
        values={words}
        onChange={next => {
          setWords(next);
          setProblem(null);
        }}
        onSubmit={() => void submit()}
      />
      {problem && <AdmissionBody tone="error">{problem}</AdmissionBody>}
      {throttledUntil !== null && (
        <AdmissionBody tone="warning">{recoveryThrottled(throttleLeft).message}</AdmissionBody>
      )}
      <AdmissionButton
        label="Continue"
        onPress={() => void submit()}
        disabled={!complete || throttledUntil !== null}
      />
      <AdmissionButton
        label={REMOVE_ACCOUNT_LABEL}
        kind="quiet"
        onPress={onSignOut}
        busy={signingOut}
      />
    </AdmissionScreen>
  );
}
