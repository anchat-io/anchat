/**
 * Mnemonic Step Component
 * Displays recovery phrase and confirmation quiz
 * Part of onboarding flow after username creation
 */

import { MnemonicManager, SeedStorage } from "@/data/crypto";
import { formatUserError } from "@/shared/errorMessages";
import { authStore } from "@/state/stores/authStore";
import { useTheme } from "@/ui/theme";
import { SimpleAuthHeader } from "@/ui/SimpleAuthHeader";
import { acquireScreenCaptureBlock, releaseScreenCaptureBlock } from "@/features/screenshotBlock";
import { useSecretClipboard } from "@/shared/hooks/useSecretClipboard";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { navigateAfterTeardown } from "@/providers/navigateAfterTeardown";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import { NEVER_ASK_PHRASE_TEXT } from "@/features/auth/neverAskText";
import { createStyles } from "./MnemonicStep.styles";

interface MnemonicStepProps {
  onConfirmed: () => void;
  onError: (error: string) => void;
  onBackPress?: () => void;
  /**
   * The phrase create() made for the account being signed up. The step never
   * makes one: in v2 the identity derives from the seed, so a phrase made for
   * an account that exists is not that account's.
   */
  initialMnemonic: string;
  /** The seed of `initialMnemonic`, derived once at create. Saved as it is. */
  initialSeed: Uint8Array;
}

const CAPTURE_OWNER = "mnemonic-step";

type ConfirmationPhase = "display" | "quiz";

export default function MnemonicStep({
  onConfirmed,
  onError,
  onBackPress,
  initialMnemonic,
  initialSeed,
}: MnemonicStepProps) {
  const { theme } = useTheme();
  const router = useGuardedRouter();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const mnemonic = initialMnemonic;
  const secretClipboard = useSecretClipboard();

  // The words are on screen from the first frame to the unmount: no screenshot
  // or recording meanwhile, the block the Settings reveal holds.
  useEffect(() => {
    acquireScreenCaptureBlock(CAPTURE_OWNER);
    return () => releaseScreenCaptureBlock(CAPTURE_OWNER);
  }, []);
  const [phase, setPhase] = useState<ConfirmationPhase>("display");
  // Quiz selection tracked by BUTTON index (position in quizWords), NOT by word
  // value. BIP-39 phrases can contain the same word twice (~3% of 12-word
  // phrases); when two quiz slots hold the same word there are two identical
  // buttons, and a value-based `includes(word)` check highlighted BOTH on a
  // single pick. Index-based tracking keeps each button independent.
  const [selectedButtons, setSelectedButtons] = useState<number[]>([]);
  const [quizWords, setQuizWords] = useState<string[]>([]);
  const [correctIndices, setCorrectIndices] = useState<number[]>([]);
  const [isSaving, setIsSaving] = useState(false);
  const [validatingIndex, setValidatingIndex] = useState<number | null>(null);

  const handleBackPress = useCallback(() => {
    // If in quiz phase, go back to display phase instead of exiting
    if (phase === "quiz") {
      setPhase("display");
      setSelectedButtons([]);
      return;
    }

    // If in display phase, use provided callback or router.back()
    if (onBackPress) {
      onBackPress();
    } else {
      if (router.canGoBack()) {
        router.back();
      } else {
        navigateAfterTeardown("/login");
      }
    }
  }, [phase, onBackPress, router]);

  // Setup quiz when moving to quiz phase
  useEffect(() => {
    if (phase === "quiz") {
      const words = mnemonic.split(" ");
      const wordList = MnemonicManager.getWordList();

      // Select 3 random positions for quiz
      const positions: number[] = [];
      while (positions.length < 3) {
        const pos = Math.floor(Math.random() * words.length);
        if (!positions.includes(pos)) {
          positions.push(pos);
        }
      }
      positions.sort((a, b) => a - b);
      setCorrectIndices(positions);

      // Create quiz options: correct words + random distractors
      const quizOptions: string[] = [];
      positions.forEach(pos => {
        quizOptions.push(words[pos]);
      });

      // Add 6 random distractors
      const distractors: string[] = [];
      while (distractors.length < 6) {
        const randomWord = wordList[Math.floor(Math.random() * wordList.length)];
        if (!words.includes(randomWord) && !distractors.includes(randomWord)) {
          distractors.push(randomWord);
        }
      }

      // Combine and shuffle
      const allOptions = [...quizOptions, ...distractors];
      for (let i = allOptions.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [allOptions[i], allOptions[j]] = [allOptions[j], allOptions[i]];
      }

      setQuizWords(allOptions);
      setSelectedButtons([]);
    }
  }, [phase, mnemonic]);

  const handleCopyMnemonic = useCallback(async () => {
    try {
      await secretClipboard.copy(mnemonic);
      showAlert("Copied", "Recovery phrase copied. The clipboard clears in 60 seconds.");
    } catch (error) {
      console.error("[MnemonicStep] Error copying mnemonic:", error);
      showAlert("Error", "Failed to copy recovery phrase");
    }
  }, [mnemonic, secretClipboard]);

  const handleContinueToQuiz = useCallback(() => {
    setPhase("quiz");
  }, []);

  const handleSaveSeed = useCallback(async () => {
    setIsSaving(true);

    try {
      const authState = authStore.getState();
      const rootId = authState.rootId;

      if (!rootId) {
        throw new Error(
          formatUserError({
            message: "Couldn't save your recovery phrase. Try again.",
            code: "AUTH-011",
          }),
        );
      }

      if (!MnemonicManager.validateMnemonic(mnemonic)) {
        throw new Error("Invalid mnemonic phrase");
      }

      // The phrase from create() comes with its seed, derived there once.
      await SeedStorage.saveSeed(rootId, initialSeed);
      await SeedStorage.markSeedConfirmed(rootId);

      onConfirmed();
    } catch (error) {
      console.error("[MnemonicStep] Error saving seed:", error);
      const errorMsg = error instanceof Error ? error.message : "Failed to save recovery phrase";
      // Reset the quiz selection so the "Verifying..." overlay (gated on
      // selectedButtons.length === 3) dismisses and the user can retry.
      setSelectedButtons([]);
      onError(errorMsg);
    } finally {
      setIsSaving(false);
    }
  }, [mnemonic, initialSeed, onConfirmed, onError]);

  const handleSelectWord = useCallback(
    async (word: string, buttonIndex: number) => {
      if (selectedButtons.length >= 3) return;
      if (selectedButtons.includes(buttonIndex)) return;
      if (validatingIndex !== null) return;

      // The slot this pick fills is the NEXT unfilled quiz position.
      const slot = selectedButtons.length;
      const words = mnemonic.split(" ");
      const expectedWordIndex = correctIndices[slot];
      const expectedWord = words[expectedWordIndex];

      // Show loading and the selection immediately for feedback
      const newSelected = [...selectedButtons, buttonIndex];
      setSelectedButtons(newSelected);
      setValidatingIndex(slot);

      // Simulate slight delay to show loading state (especially on last word)
      await new Promise(resolve => setTimeout(resolve, 400));

      if (word !== expectedWord) {
        setSelectedButtons(selectedButtons);
        setValidatingIndex(null);
        showAlert(
          "Incorrect",
          `The word at position ${expectedWordIndex + 1} is incorrect. Please try again.`,
        );
        return;
      }

      setValidatingIndex(null);

      // If all 3 words selected correctly, proceed to save
      if (newSelected.length === 3) {
        handleSaveSeed();
      }
    },
    [mnemonic, selectedButtons, correctIndices, validatingIndex, handleSaveSeed],
  );

  const words = mnemonic.split(" ");

  if (phase === "display") {
    return (
      <>
        {/* No way back from here: the account and its wallet are
            already being made, and leaving lost them. The quiz still goes back here. */}
        <SimpleAuthHeader title="Save Your Recovery Phrase" showBack={false} />
        <View style={styles.container}>
          <ScrollView
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.content}>
              <Text style={styles.warning}>
                ⚠️ If you lose these words, you will lose access to your account. Write them down in
                a safe place.
              </Text>
              <Text style={styles.warning}>{NEVER_ASK_PHRASE_TEXT}</Text>

              <View style={styles.mnemonicContainer}>
                {words.map((word, index) => (
                  <View key={index} style={styles.wordChip}>
                    <Text style={styles.wordNumber}>{index + 1}</Text>
                    <Text style={styles.wordText}>{word}</Text>
                  </View>
                ))}
              </View>

              <TouchableOpacity style={styles.copyButton} onPress={handleCopyMnemonic}>
                <Text style={styles.copyButtonText}>Copy to Clipboard</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.continueButton} onPress={handleContinueToQuiz}>
                <Text style={styles.continueButtonText}>I've Saved These Words</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </View>
      </>
    );
  }

  // Quiz phase
  const positionsToFill = correctIndices.map(idx => idx + 1); // 1-indexed for display

  return (
    <View style={{ flex: 1 }}>
      <SimpleAuthHeader
        title="Confirm  Recovery Phrase"
        onBackPress={handleBackPress}
        showBack={true} // Always allow going back to display phase from quiz
      />
      <View style={styles.container}>
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.content}>
            <Text style={styles.quizInstructions}>
              Select the words at positions {positionsToFill.join(", ")} in the correct order:
            </Text>

            <View style={styles.quizContainer}>
              {correctIndices.map((correctIdx, quizPos) => {
                // Resolve the slot's word from the picked BUTTON index.
                const pickedButton = selectedButtons[quizPos];
                const selectedWord =
                  pickedButton !== undefined ? quizWords[pickedButton] : undefined;
                const isValidating = validatingIndex === quizPos;
                return (
                  <View key={quizPos} style={styles.quizSlot}>
                    <Text style={styles.quizSlotNumber}>{correctIdx + 1}</Text>
                    <View style={[styles.quizSlotContent, selectedWord && styles.quizSlotFilled]}>
                      {isValidating ? (
                        <View style={styles.validatingContainer}>
                          <Spinner size={20} tone="brand" />
                          <Text style={[styles.validatingText, { color: theme.colors.primary }]}>
                            Verifying...
                          </Text>
                        </View>
                      ) : selectedWord ? (
                        <View style={styles.quizSlotWordContainer}>
                          <Text style={styles.quizSlotWord}>{selectedWord}</Text>
                        </View>
                      ) : (
                        <Text style={styles.quizSlotPlaceholder}>Select word...</Text>
                      )}
                    </View>
                  </View>
                );
              })}
            </View>

            <View style={styles.wordOptionsContainer}>
              {quizWords.map((word, index) => {
                // Selection keyed on the BUTTON index — a duplicate word in the
                // phrase renders two identical buttons, and each must
                // select/highlight independently.
                const isSelected = selectedButtons.includes(index);
                const isDisabled = selectedButtons.length >= 3 && !isSelected;
                return (
                  <TouchableOpacity
                    key={index}
                    style={[
                      styles.wordOption,
                      isSelected && styles.wordOptionSelected,
                      isDisabled && styles.wordOptionDisabled,
                    ]}
                    onPress={() => handleSelectWord(word, index)}
                    disabled={isDisabled || isSaving || validatingIndex !== null}
                  >
                    <Text
                      style={[styles.wordOptionText, isSelected && styles.wordOptionTextSelected]}
                    >
                      {word}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        </ScrollView>
      </View>

      {/* Full-screen dark overlay with spinner while saving/transitioning */}
      {(isSaving || selectedButtons.length === 3) && (
        <View style={overlayStyles.overlay}>
          <Spinner size={36} tone="brand" />
          <Text style={overlayStyles.overlayText}>Verifying...</Text>
        </View>
      )}
    </View>
  );
}

const overlayStyles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.85)",
    justifyContent: "center",
    alignItems: "center",
    zIndex: 100,
  },
  overlayText: {
    color: "#FFFFFF",
    fontSize: 16,
    marginTop: 16,
  },
});
