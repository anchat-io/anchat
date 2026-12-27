/**
 * RestoreMnemonicStep Component
 * Import account via 12/24 word recovery phrase
 */

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import React, { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { acquireScreenCaptureBlock, releaseScreenCaptureBlock } from "@/features/screenshotBlock";
import { judgeRestoreEntry } from "@/data/crypto/v2/recoveryWords";
import { isGuessablePhrase } from "@/data/crypto/mnemonic/guessablePhrase";
import { refuseGuessablePhrase } from "../services/restorePhraseDialogs";
import { FORGET_THIS_ACCOUNT, wordsForAccountLine } from "../restorePhraseCopy";
import {
  type FriendlyError,
  recoveryPhraseWordCount,
  recoveryWordsInSeedField,
} from "@/shared/errorMessages";
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Text,
  TouchableOpacity,
  StyleSheet,
  View,
} from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput, withNoDictation } from "@/ui/PrivateTextInput";
import { ArrivalScreen } from "@/features/deviceAdmission/components/ArrivalScreen";
import { wordsArrivalView } from "@/shared/arrivalView";
import { useLinkArrival } from "@/features/deviceLink/linkArrival";
import { useNetworkStatus } from "@/infrastructure/sync/connection/useNetworkStatus";
import * as Clipboard from "expo-clipboard";
import { pastedPhrase } from "../services/pastedPhrase";
import { pressForget } from "./forgetPress";

const CAPTURE_OWNER = "restore-mnemonic-step";

interface RestoreMnemonicStepProps {
  onRestore: (mnemonic: string) => Promise<void>;
  onBack: () => void;
  error?: string | null;
  /**
   * Opened by a tap on an account whose wallet this phone no longer holds: a text button under
   * Restore forgets it (`onForget` asks first), and when its key is gone too (`keyGone`) the line
   * above the field says so. Absent, the step is the typed restore as it always was. The button
   * shows the spinner until `onForget` settles, and every control of the step waits for it.
   */
  forAccount?: { name: string; keyGone: boolean; onForget: () => Promise<void> };
}

export default function RestoreMnemonicStep({
  onRestore,
  onBack,
  error,
  forAccount,
}: RestoreMnemonicStepProps) {
  const { theme } = useTheme();
  const [mnemonic, setMnemonic] = useState("");
  const [isImporting, setIsImporting] = useState(false);
  // Set in the same frame as the press: a second tap before the disabled
  // button renders is not a second restore of the same words.
  const importing = useRef(false);
  // The Forget, the same way: the spinner in its button from the press until it settles.
  const [isForgetting, setIsForgetting] = useState(false);
  const forgetting = useRef(false);
  // Either running: every control of the step waits.
  const busy = isImporting || isForgetting;
  const net = useNetworkStatus();
  const arrival = useLinkArrival();
  // What Restore said of the entry it was pressed on; cleared by any edit.
  const [entryNote, setEntryNote] = useState<FriendlyError | null>(null);

  // The words typed here are the account: no screenshot or recording while the
  // field shows them, the block the Settings reveal holds.
  useEffect(() => {
    acquireScreenCaptureBlock(CAPTURE_OWNER);
    return () => releaseScreenCaptureBlock(CAPTURE_OWNER);
  }, []);

  const wordCount = mnemonic.trim().split(/\s+/).filter(Boolean).length;
  const isValid = wordCount === 12 || wordCount === 24;
  // The entry is judged when Restore is pressed, never while typing: the 6
  // recovery words come from the same list as the phrase, so a 12-word phrase
  // looks like them at its 6th word (and a 24-word one at its 18th).
  const hasEntry = wordCount > 0;

  const onChangeMnemonic = useCallback((text: string) => {
    setMnemonic(text);
    setEntryNote(null);
  }, []);

  // Paste puts the clipboard's words in the field and then empties the
  // clipboard, so the phrase does not stay where other apps can read it.
  const onPaste = useCallback(async () => {
    try {
      const words = pastedPhrase(await Clipboard.getStringAsync());
      if (!words) return;
      onChangeMnemonic(words);
      await Clipboard.setStringAsync("");
    } catch {
      // Nothing pasted: the field keeps what it had.
    }
  }, [onChangeMnemonic]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: { flex: 1, backgroundColor: theme.colors.background },
        content: {
          flexGrow: 1,
          paddingHorizontal: theme.spacing.md,
          paddingVertical: theme.spacing.lg,
          justifyContent: "center",
        },
        title: {
          fontSize: theme.typography.fontSize.lg,
          fontWeight: theme.typography.fontWeight.bold,
          color: theme.colors.text,
          textAlign: "center",
          marginBottom: theme.spacing.sm,
        },
        subtitle: {
          fontSize: theme.typography.fontSize.sm,
          color: theme.colors.textSecondary,
          textAlign: "center",
          marginBottom: theme.spacing.xs,
        },
        hint: {
          fontSize: theme.typography.fontSize.sm,
          color: theme.colors.textSecondary,
          textAlign: "center",
          marginBottom: theme.spacing.lg,
        },
        accountLine: {
          fontSize: theme.typography.fontSize.sm,
          color: theme.colors.text,
          textAlign: "center",
          marginBottom: theme.spacing.md,
        },
        // Drawn as Restore is, in the error colour: a second full button, not a link.
        forgetButton: {
          backgroundColor: theme.colors.error,
          paddingVertical: theme.spacing.md,
          borderRadius: theme.borderRadius.md,
          alignItems: "center",
          marginBottom: theme.spacing.md,
        },
        forgetButtonText: {
          fontSize: theme.typography.fontSize.lg,
          fontWeight: theme.typography.fontWeight.bold,
          color: "#000",
        },
        belowInput: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          marginBottom: theme.spacing.lg,
        },
        fieldActions: { flexDirection: "row", gap: theme.spacing.sm },
        pasteButton: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingVertical: 6,
          paddingHorizontal: 12,
          borderWidth: 1,
          borderColor: "rgba(255,255,255,0.25)",
          borderRadius: theme.borderRadius.md,
        },
        pasteText: {
          fontSize: theme.typography.fontSize.sm,
          fontWeight: theme.typography.fontWeight.medium,
          color: theme.colors.text,
        },
        input: {
          backgroundColor: "rgba(255,255,255,0.08)",
          borderWidth: 1,
          borderColor: "rgba(255,255,255,0.15)",
          borderRadius: theme.borderRadius.md,
          padding: theme.spacing.md,
          color: theme.colors.text,
          fontSize: theme.typography.fontSize.md,
          minHeight: 120,
          textAlignVertical: "top",
          lineHeight: 24,
          marginBottom: theme.spacing.sm,
        },
        wordCount: {
          fontSize: theme.typography.fontSize.xs,
          color: isValid ? theme.colors.primary : theme.colors.textSecondary,
          textAlign: "right",
        },
        restoreButton: {
          backgroundColor: theme.colors.primary,
          paddingVertical: theme.spacing.md,
          borderRadius: theme.borderRadius.md,
          alignItems: "center",
          marginBottom: theme.spacing.md,
        },
        restoreButtonDisabled: { opacity: 0.5 },
        restoreButtonText: {
          fontSize: theme.typography.fontSize.lg,
          fontWeight: theme.typography.fontWeight.bold,
          color: "#000",
        },
        backText: {
          textAlign: "center",
          color: theme.colors.textSecondary,
          fontSize: theme.typography.fontSize.sm,
          paddingVertical: theme.spacing.sm,
        },
        errorText: {
          textAlign: "center",
          color: "rgba(255, 120, 120, 1)",
          fontSize: theme.typography.fontSize.sm,
          marginBottom: theme.spacing.md,
        },
      }),
    [theme, isValid],
  );

  const handleRestore = useCallback(async () => {
    if (importing.current || forgetting.current) return;
    const judged = judgeRestoreEntry(mnemonic);
    if (judged.kind === "recovery-words") {
      // The 6 recovery words (or phrase + words run together) are never a
      // phrase: say which is which.
      setEntryNote(recoveryWordsInSeedField);
      return;
    }
    if (judged.kind === "wrong-count") {
      setEntryNote(recoveryPhraseWordCount(judged.words));
      return;
    }
    // A phrase anyone could guess is refused here, before any key is derived
    // or anything is sent: an account on it is anyone's.
    if (isGuessablePhrase(mnemonic)) {
      setEntryNote(null);
      refuseGuessablePhrase();
      return;
    }
    setEntryNote(null);
    importing.current = true;
    setIsImporting(true);
    try {
      // Yield to the event loop so React paints the spinner before heavy crypto/SDK work starts
      await new Promise(resolve => requestAnimationFrame(resolve));
      const normalized = mnemonic.trim().replace(/\s+/g, " ").toLowerCase();
      await onRestore(normalized);
    } finally {
      importing.current = false;
      setIsImporting(false);
    }
  }, [mnemonic, onRestore]);

  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      <ScrollView
        style={styles.container}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.title}>Recovery Phrase</Text>
        <Text style={styles.subtitle}>Only AnChat recovery phrases are supported.</Text>
        <Text style={styles.hint}>
          {withNoDictation("Type the words in order, with a space between each word.")}
        </Text>

        {forAccount?.keyGone && (
          <Text style={styles.accountLine}>{wordsForAccountLine(forAccount.name)}</Text>
        )}

        <PrivateTextInput
          style={[styles.input, busy && { opacity: 0.5 }]}
          placeholder="Enter your recovery phrase..."
          placeholderTextColor={theme.colors.textSecondary}
          value={mnemonic}
          onChangeText={onChangeMnemonic}
          // Safe upper bound: 24-word BIP-39 phrase ≈ 215 chars (24×8 + spaces);
          // 300 leaves whitespace/paste buffer while blocking pathological input.
          maxLength={300}
          multiline
          autoCapitalize="none"
          noSuggestions
          // The recovery phrase: never learned, whatever the "Keyboard suggestions"
          // setting says.
          alwaysPrivate
          // Block edits while the import + auth flow is running. Without
          // this the user can keep typing/erasing during the async chain
          // (mnemonic → SDK import → server auth) which can corrupt state.
          editable={!busy}
        />

        <View style={styles.belowInput}>
          <View style={styles.fieldActions}>
            <TouchableOpacity
              onPress={() => void onPaste()}
              disabled={busy}
              activeOpacity={0.7}
              accessibilityRole="button"
              style={[styles.pasteButton, busy && { opacity: 0.4 }]}
            >
              <IconSymbol name="doc.on.clipboard" size={14} color={theme.colors.text} />
              <Text style={styles.pasteText}>Paste</Text>
            </TouchableOpacity>
            {hasEntry && (
              <TouchableOpacity
                onPress={() => onChangeMnemonic("")}
                disabled={busy}
                activeOpacity={0.7}
                accessibilityRole="button"
                style={[styles.pasteButton, busy && { opacity: 0.4 }]}
              >
                <IconSymbol name="xmark" size={14} color={theme.colors.text} />
                <Text style={styles.pasteText}>Clear</Text>
              </TouchableOpacity>
            )}
          </View>
          <Text style={styles.wordCount}>{wordCount} words</Text>
        </View>

        {entryNote && <Text style={styles.errorText}>{entryNote.message}</Text>}
        {error && <Text style={styles.errorText}>{error}</Text>}

        <TouchableOpacity
          style={[styles.restoreButton, (!hasEntry || busy) && styles.restoreButtonDisabled]}
          onPress={handleRestore}
          disabled={!hasEntry || busy}
          activeOpacity={0.8}
        >
          {isImporting ? (
            <Spinner size={20} tone="onPrimary" />
          ) : (
            <Text style={styles.restoreButtonText}>Restore</Text>
          )}
        </TouchableOpacity>

        {forAccount && (
          <TouchableOpacity
            onPress={() => {
              Keyboard.dismiss();
              void pressForget(forgetting, setIsForgetting, forAccount.onForget);
            }}
            disabled={busy}
            activeOpacity={0.7}
            accessibilityRole="button"
            style={[styles.forgetButton, busy && styles.restoreButtonDisabled]}
          >
            {isForgetting ? (
              <Spinner size={20} tone="onPrimary" />
            ) : (
              <Text style={styles.forgetButtonText}>{FORGET_THIS_ACCOUNT}</Text>
            )}
          </TouchableOpacity>
        )}

        <TouchableOpacity
          onPress={() => {
            Keyboard.dismiss();
            setTimeout(onBack, 250);
          }}
          activeOpacity={0.7}
          disabled={busy}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            alignSelf: "center",
            paddingVertical: 12,
            paddingHorizontal: 24,
            gap: 6,
            marginTop: theme.spacing.md,
            borderWidth: 1,
            borderColor: "rgba(255,255,255,0.25)",
            borderRadius: theme.borderRadius.md,
            minWidth: 120,
            opacity: busy ? 0.4 : 1,
          }}
        >
          <IconSymbol name="chevron.left" size={16} color={theme.colors.text} />
          <Text
            style={{
              color: theme.colors.text,
              fontSize: theme.typography.fontSize.md,
              fontWeight: theme.typography.fontWeight.bold,
            }}
          >
            Back
          </Text>
        </TouchableOpacity>
      </ScrollView>
      {isImporting && (
        // The arrival screen over the field during the import and its sign-in: the
        // same "Adding this phone" the gate keeps after the sign-in, so the way in is one screen.
        // It blocks every interaction — the field must not accept edits and Restore/Back must not
        // be tapped again while the chain (phrase → SDK import → server auth) runs.
        <View style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.background }]}>
          <ArrivalScreen
            view={wordsArrivalView(
              arrival?.kind === "words-account",
              net.isLoading || (net.isConnected && net.isInternetReachable),
            )}
            actions={null}
          />
        </View>
      )}
    </KeyboardAvoidingView>
  );
}
