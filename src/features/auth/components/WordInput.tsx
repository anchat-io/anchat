/**
 * Word Input Grid Component
 * Displays 12 separate inputs for mnemonic words (like Phantom wallet)
 */

import type { Theme } from "@/ui/theme";
import * as Clipboard from "expo-clipboard";
import React, { useCallback, useMemo, useRef } from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { NoDictationHint, PrivateTextInput, type PrivateTextInputRef } from "@/ui/PrivateTextInput";
import { createStyles } from "./WordInput.styles";

interface WordInputProps {
  words: string[];
  onWordsChange: (words: string[]) => void;
  disabled?: boolean;
  theme: Theme;
}

interface WordItem {
  index: number;
  word: string;
}

export const WordInput = React.forwardRef<PrivateTextInputRef[], WordInputProps>(
  ({ words, onWordsChange, disabled = false, theme }, ref) => {
    const inputRefs = useRef<(PrivateTextInputRef | null)[]>([]);

    const styles = useMemo(() => createStyles(theme), [theme]);

    const handleWordChange = useCallback(
      (index: number, text: string) => {
        const cleanedText = text.trim().toLowerCase();
        const newWords = [...words];
        newWords[index] = cleanedText;
        onWordsChange(newWords);

        // Auto-focus next input if user typed a space or entered a word
        if (text.endsWith(" ") || (cleanedText.length > 0 && index < 11)) {
          if (cleanedText.length > 0 && text.includes(" ")) {
            // User pasted or typed space, move to next
            const nextIndex = index + 1;
            if (nextIndex < 12 && inputRefs.current[nextIndex]) {
              inputRefs.current[nextIndex]?.focus();
            }
          }
        }
      },
      [words, onWordsChange],
    );

    const handleClear = useCallback(() => {
      onWordsChange(Array(12).fill(""));
      // Focus first input
      inputRefs.current[0]?.focus();
    }, [onWordsChange]);

    const handlePaste = useCallback(async () => {
      try {
        const text = await Clipboard.getStringAsync();
        if (text) {
          const pastedWords = text.trim().toLowerCase().split(/\s+/).slice(0, 12);
          const newWords = [...words];
          for (let i = 0; i < Math.min(pastedWords.length, 12); i++) {
            newWords[i] = pastedWords[i];
          }
          onWordsChange(newWords);
        }
      } catch (error) {
        console.warn("[WordInput] Error pasting from clipboard:", error);
      }
    }, [words, onWordsChange]);

    const wordItems: WordItem[] = useMemo(
      () => Array.from({ length: 12 }, (_, i) => ({ index: i, word: words[i] || "" })),
      [words],
    );

    const filledCount = words.filter(w => w.length > 0).length;

    const renderRow = (startIdx: number) => {
      const items = wordItems.slice(startIdx, startIdx + 3);
      return (
        <View key={startIdx} style={[styles.row, startIdx === 9 && styles.lastRow]}>
          {items.map(item => (
            <View key={item.index} style={styles.wordInputWrapper}>
              <Text style={styles.wordNumber}>{item.index + 1}</Text>
              <PrivateTextInput
                ref={el => {
                  inputRefs.current[item.index] = el;
                }}
                style={[
                  styles.wordInput,
                  item.word.length > 0 && !item.word.match(/^[a-z]+$/) && styles.wordInputError,
                ]}
                value={item.word}
                onChangeText={(text: string) => handleWordChange(item.index, text)}
                placeholderTextColor={theme.colors.textSecondary}
                autoCapitalize="none"
                noSuggestions
                // The recovery words: the keyboard never learns them, whatever the
                // "Keyboard suggestions" setting says.
                alwaysPrivate
                editable={!disabled}
                maxLength={20}
              />
            </View>
          ))}
        </View>
      );
    };

    return (
      <View style={styles.container}>
        <View style={styles.gridContainer}>
          {renderRow(0)}
          {renderRow(3)}
          {renderRow(6)}
          {renderRow(9)}
          <Text style={styles.stats}>{filledCount} / 12 words filled</Text>
          <NoDictationHint />
        </View>

        <View style={styles.pasteContainer}>
          <TouchableOpacity style={styles.pasteButton} onPress={handlePaste} disabled={disabled}>
            <Text style={styles.pasteButtonText}>Paste All</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.clearButton} onPress={handleClear} disabled={disabled}>
            <Text style={styles.clearButtonText}>Clear All</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  },
);

WordInput.displayName = "WordInput";
