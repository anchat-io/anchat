/**
 * A new account's recovery words: create them,
 * show them once, have them typed back, and only then make the vault final.
 *
 * The order is the server's, and it matters. `prepare` stores the vault
 * UNCONFIRMED — replaceable, because nobody holds its words yet. The words are
 * then shown ONCE. `confirm` makes the vault final and publishes the account's
 * first device; from then on the words never change. So:
 *
 *   - a failed `prepare` may simply run again: nothing was shown;
 *   - once the words are on screen they are the words — a failed `confirm`
 *     retries `confirm` with the SAME prepared words, never a new set the user
 *     has not written down.
 *
 * The words live in this component's state and nowhere else: not the
 * clipboard (no copy path, not selectable), not a log, not the database. The
 * screen blocks capture while they are visible, as the recovery-phrase reveal
 * does. They are shown in the accent colour and numbered 1–6 so they are never
 * mistaken for the 12-word recovery phrase.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import { PrivateTextInput } from "@/ui/PrivateTextInput";

import { useTheme } from "@/ui/theme";
import { logger } from "@/infrastructure/logger";
import { useGenesisWords, type PreparedWords } from "@/presentation/hooks/useDeviceAdmission";
import { acquireScreenCaptureBlock, releaseScreenCaptureBlock } from "@/features/screenshotBlock";
import { formatUserError, humanizeAdmissionError } from "@/shared/errorMessages";
import {
  AdmissionBody,
  AdmissionButton,
  AdmissionScreen,
  AdmissionWorking,
} from "./AdmissionScreen";
import { RECOVERY_WORDS_RESTORE_TEXT } from "../recoveryProfileText";
import { NEVER_ASK_RECOVERY_WORDS_TEXT } from "@/features/auth/neverAskText";
import {
  RecoveryWordInputs,
  completeRecoveryWords,
  emptyRecoveryWords,
} from "./RecoveryWordInputs";

const CAPTURE_OWNER = "recovery-words-setup";

type AppTheme = ReturnType<typeof useTheme>["theme"];

type Step =
  | "intro"
  | "preparing"
  | "show"
  | "retype"
  | "confirming"
  | "skip-confirm"
  | "skipping"
  | "done";

/**
 * What the owner types to skip the words. A tap is not enough:
 * the choice is final for the account, and it is the difference between
 * "recoverable" and "lost with the last device".
 */
const SKIP_CONFIRMATION = "SKIP";

export function RecoveryWordsSetup() {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const { prepare, confirm, skip } = useGenesisWords();
  const [skipTyped, setSkipTyped] = useState("");
  const [skipError, setSkipError] = useState<string | null>(null);
  const [step, setStep] = useState<Step>("intro");
  const [prepared, setPrepared] = useState<PreparedWords | null>(null);
  const [typed, setTyped] = useState<string[]>(emptyRecoveryWords);
  const [prepareError, setPrepareError] = useState<string | null>(null);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  // No capture while the words, or the user's copy of them, are on screen.
  const showing = step === "show" || step === "retype";
  useEffect(() => {
    if (!showing) return;
    acquireScreenCaptureBlock(CAPTURE_OWNER);
    return () => releaseScreenCaptureBlock(CAPTURE_OWNER);
  }, [showing]);

  // Leaving the screen takes the words with it (best effort: strings are
  // immutable, but the array that holds them is not kept), and R with them: words never confirmed record nothing R derives.
  const wordsRef = useRef<string[] | null>(null);
  const heldRef = useRef<PreparedWords["recoveryKey"] | null>(null);
  useEffect(
    () => () => {
      wordsRef.current?.fill("");
      wordsRef.current = null;
      heldRef.current?.discard();
      heldRef.current = null;
    },
    [],
  );

  const runPrepare = useCallback(async () => {
    setPrepareError(null);
    setStep("preparing");
    try {
      const next = await prepare();
      // A new set replaces any earlier one: its R is let go, never recorded.
      heldRef.current?.discard();
      heldRef.current = next.recoveryKey;
      wordsRef.current = next.words;
      setPrepared(next);
      setTyped(emptyRecoveryWords());
      setStep("show");
    } catch (err) {
      logger.warn("admission.genesis_prepare_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setPrepareError(
        formatUserError(
          humanizeAdmissionError(err, "ADM-001", "Couldn't create your recovery words. Try again."),
        ),
      );
      setStep("intro");
    }
  }, [prepare]);

  const runConfirm = useCallback(async () => {
    if (!prepared) return;
    setConfirmError(null);
    setStep("confirming");
    try {
      await confirm(prepared);
      // The vault is final and version 1 is on its way: the words have done
      // their job here. The standing turning to member takes this screen away.
      prepared.words.fill("");
      wordsRef.current = null;
      heldRef.current = null;
      setPrepared(null);
      setTyped(emptyRecoveryWords());
      setStep("done");
    } catch (err) {
      logger.warn("admission.genesis_confirm_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setConfirmError(
        formatUserError(
          humanizeAdmissionError(
            err,
            "ADM-002",
            "Couldn't finish setting up your account. Try again.",
          ),
        ),
      );
      setStep("confirming");
    }
  }, [confirm, prepared]);

  const runSkip = useCallback(async () => {
    setSkipError(null);
    setStep("skipping");
    try {
      await skip();
      setStep("done");
    } catch (err) {
      logger.warn("admission.genesis_skip_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      setSkipError(
        formatUserError(
          humanizeAdmissionError(
            err,
            "ADM-032",
            "Couldn't finish setting up your account. Try again.",
          ),
        ),
      );
      setStep("skip-confirm");
    }
  }, [skip]);

  if (step === "skipping") {
    return (
      <AdmissionScreen title="No recovery words">
        <AdmissionWorking label="Setting up your account…" />
      </AdmissionScreen>
    );
  }

  if (step === "skip-confirm") {
    const typedOk = skipTyped.trim().toUpperCase() === SKIP_CONFIRMATION;
    return (
      <AdmissionScreen title="No recovery words?">
        <AdmissionBody tone="warning">
          Without recovery words, a new device can join this account only through one of your
          devices (its approval or its QR code). If you lose all of your devices, this account is
          gone for good, with your profile and your friends. Messages in direct chats and private
          groups never come back in any case: they live only on your devices. Your wallet stays
          recoverable with your recovery phrase.
        </AdmissionBody>
        <AdmissionBody tone="warning">
          This is final: recovery words can never be added to this account later.
        </AdmissionBody>
        <AdmissionBody>Type {SKIP_CONFIRMATION} to continue without recovery words.</AdmissionBody>
        <PrivateTextInput
          style={styles.skipInput}
          value={skipTyped}
          onChangeText={setSkipTyped}
          autoCapitalize="characters"
          noSuggestions
          accessibilityLabel={`Type ${SKIP_CONFIRMATION} to confirm`}
          placeholder={SKIP_CONFIRMATION}
          placeholderTextColor={theme.colors.textSecondary}
        />
        {skipError && <AdmissionBody tone="error">{skipError}</AdmissionBody>}
        <AdmissionButton
          label="Continue without recovery words"
          kind="secondary"
          onPress={() => void runSkip()}
          disabled={!typedOk}
        />
        <AdmissionButton
          label="Create recovery words instead"
          kind="quiet"
          onPress={() => {
            setSkipTyped("");
            setSkipError(null);
            setStep("intro");
          }}
        />
      </AdmissionScreen>
    );
  }

  if (step === "preparing") {
    return (
      <AdmissionScreen title="Recovery words">
        <AdmissionWorking label="Preparing — this takes a few seconds" />
      </AdmissionScreen>
    );
  }

  if (step === "done") {
    return (
      <AdmissionScreen title="Recovery words">
        <AdmissionWorking label="Setting up your account…" />
      </AdmissionScreen>
    );
  }

  if (step === "confirming") {
    return (
      <AdmissionScreen title="Recovery words">
        {confirmError ? (
          <>
            <AdmissionBody tone="error">{confirmError}</AdmissionBody>
            <AdmissionButton label="Try again" onPress={() => void runConfirm()} />
          </>
        ) : (
          <AdmissionWorking label="Setting up your account…" />
        )}
      </AdmissionScreen>
    );
  }

  if (step === "show" && prepared) {
    return (
      <AdmissionScreen title="Your recovery words">
        <AdmissionBody>
          Write these 6 words down, in order, and keep them apart from your recovery phrase. They
          are shown only once.
        </AdmissionBody>
        {/* What the words bring back, and what they do not. */}
        <AdmissionBody>{RECOVERY_WORDS_RESTORE_TEXT}</AdmissionBody>
        <AdmissionBody tone="warning">{NEVER_ASK_RECOVERY_WORDS_TEXT}</AdmissionBody>
        <View style={styles.grid}>
          {prepared.words.map((word, i) => (
            <View key={i} style={styles.cell}>
              <Text style={styles.cellIndex} selectable={false}>
                {i + 1}
              </Text>
              <Text style={styles.cellWord} selectable={false}>
                {word}
              </Text>
            </View>
          ))}
        </View>
        <AdmissionButton label="I've written them down" onPress={() => setStep("retype")} />
      </AdmissionScreen>
    );
  }

  if (step === "retype" && prepared) {
    const complete = completeRecoveryWords(typed, prepared.words);
    return (
      <AdmissionScreen title="Type them back">
        <AdmissionBody>Enter the 6 words in the order you wrote them down.</AdmissionBody>
        <RecoveryWordInputs
          values={typed}
          onChange={setTyped}
          expected={prepared.words}
          onSubmit={() => {
            if (completeRecoveryWords(typed, prepared.words)) void runConfirm();
          }}
        />
        <AdmissionButton label="Confirm" onPress={() => void runConfirm()} disabled={!complete} />
        <AdmissionButton label="Back" kind="quiet" onPress={() => setStep("show")} />
      </AdmissionScreen>
    );
  }

  return (
    <AdmissionScreen title="Recovery words">
      <AdmissionBody>
        6 words that, with your 12-word recovery phrase, bring back your account, your profile and
        your friends if you ever lose all of your devices. They are NOT your recovery phrase — keep
        them separately.
      </AdmissionBody>
      <AdmissionBody tone="warning">
        Without these words, losing every device loses this account; your wallet still comes back
        with your recovery phrase. Messages in direct chats and private groups never come back: they
        live only on your devices.
      </AdmissionBody>
      {prepareError && <AdmissionBody tone="error">{prepareError}</AdmissionBody>}
      <AdmissionButton
        label={prepareError ? "Try again" : "Create my recovery words"}
        onPress={() => void runPrepare()}
      />
      <AdmissionButton
        label="Skip recovery words"
        kind="quiet"
        onPress={() => setStep("skip-confirm")}
      />
    </AdmissionScreen>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    grid: {
      flexDirection: "row",
      flexWrap: "wrap",
      justifyContent: "space-between",
      marginBottom: 16,
    },
    cell: {
      width: "48%",
      flexDirection: "row",
      alignItems: "center",
      borderWidth: 1.5,
      borderColor: theme.colors.accent,
      borderRadius: 10,
      paddingVertical: 12,
      paddingHorizontal: 12,
      marginBottom: 10,
      backgroundColor: theme.colors.surface,
    },
    cellIndex: {
      width: 22,
      fontSize: 14,
      fontWeight: "700",
      color: theme.colors.accent,
    },
    cellWord: { fontSize: 17, fontWeight: "600", color: theme.colors.text },
    skipInput: {
      borderWidth: 1.5,
      borderColor: theme.colors.border,
      borderRadius: 10,
      paddingVertical: 12,
      paddingHorizontal: 14,
      fontSize: 17,
      color: theme.colors.text,
      marginBottom: 16,
    },
  });
