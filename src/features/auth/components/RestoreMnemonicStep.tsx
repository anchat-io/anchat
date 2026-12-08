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
import { NoDictationHint, PrivateTextInput } from "@/ui/PrivateTextInput";
import { ArrivalScreen } from "@/features/deviceAdmission/components/ArrivalScreen";
import { wordsArrivalView } from "@/shared/arrivalView";
import { useLinkArrival } from "@/features/deviceLink/linkArrival";
import { useNetworkStatus } from "@/infrastructure/sync/connection/useNetworkStatus";

const CAPTURE_OWNER = "restore-mnemonic-step";

interface RestoreMnemonicStepProps {
  onRestore: (mnemonic: string) => Promise<void>;
  onBack: () => void;
  error?: string | null;
}

export default function RestoreMnemonicStep({
  onRestore,
  onBack,
  error,
}: RestoreMnemonicStepProps) {
  const { theme } = useTheme();
  const [mnemonic, setMnemonic] = useState("");
  const [isImporting, setIsImporting] = useState(false);
  // Set in the same frame as the press: a second tap before the disabled
  // button renders is not a second restore of the same words.
  const importing = useRef(false);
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
          marginBottom: theme.spacing.lg,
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
          marginBottom: theme.spacing.lg,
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
    if (importing.current) return;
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

        <PrivateTextInput
          style={[styles.input, isImporting && { opacity: 0.5 }]}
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
          editable={!isImporting}
        />

        <NoDictationHint />

        <Text style={styles.wordCount}>{wordCount} words</Text>

        {entryNote && <Text style={styles.errorText}>{entryNote.message}</Text>}
        {error && <Text style={styles.errorText}>{error}</Text>}

        <TouchableOpacity
          style={[styles.restoreButton, (!hasEntry || isImporting) && styles.restoreButtonDisabled]}
          onPress={handleRestore}
          disabled={!hasEntry || isImporting}
          activeOpacity={0.8}
        >
          {isImporting ? (
            <Spinner size={20} tone="onPrimary" />
          ) : (
            <Text style={styles.restoreButtonText}>Restore</Text>
          )}
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => {
            Keyboard.dismiss();
            setTimeout(onBack, 250);
          }}
          activeOpacity={0.7}
          disabled={isImporting}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            alignSelf: "center",
            paddingVertical: 12,
            paddingHorizontal: 24,
            gap: 6,
            marginTop: theme.spacing.md,
            backgroundColor: theme.colors.primary,
            borderRadius: theme.borderRadius.md,
            minWidth: 120,
            opacity: isImporting ? 0.4 : 1,
          }}
        >
          <IconSymbol name="chevron.left" size={16} color="#000" />
          <Text
            style={{
              color: "#000",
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
