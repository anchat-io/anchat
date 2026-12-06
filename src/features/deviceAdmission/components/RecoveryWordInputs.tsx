/**
 * Six fields for the 6 recovery words — used to type
 * them back when they are created, and to type them in for a recovery.
 *
 * Every recovery word is a word of the list, so a typo can be caught the
 * moment it is typed rather than after a slow check: the field suggests list
 * words from the first letters, and a field whose letters start no list word
 * says so at once. With `expected` (typing them back), a list word that is not
 * the word at that position is refused too.
 *
 * The keyboard is kept from learning or suggesting them: the shared
 * PrivateTextInput (no learning, no autofill, no autocorrect or
 * spell check on iOS), no suggestion strip, and on Android the "visible
 * password" keyboard, which is the one that shows none. The words are held by the
 * parent in component state only, never anywhere that outlives the screen.
 */

import React, { useCallback, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { NoDictationHint, PrivateTextInput, type PrivateTextInputRef } from "@/ui/PrivateTextInput";

import { useTheme } from "@/ui/theme";
import {
  RECOVERY_WORD_COUNT,
  normalizeRecoveryWord,
  recoveryWordSuggestions,
} from "@/data/crypto/v2/recoveryWords";
import { recoveryWordMismatch, recoveryWordNotOnList } from "@/shared/errorMessages";

type AppTheme = ReturnType<typeof useTheme>["theme"];

/** Six empty fields. */
export function emptyRecoveryWords(): string[] {
  return Array.from({ length: RECOVERY_WORD_COUNT }, () => "");
}

/**
 * The six words as the list spells them, once every field holds a list word
 * (and, with `expected`, the right one). Null while any field does not.
 */
export function completeRecoveryWords(
  values: ReadonlyArray<string>,
  expected?: ReadonlyArray<string>,
): string[] | null {
  if (values.length !== RECOVERY_WORD_COUNT) return null;
  const out: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const word = normalizeRecoveryWord(values[i]);
    if (!word) return null;
    if (expected && word !== expected[i]) return null;
    out.push(word);
  }
  return out;
}

/** What one field has to say about itself, or null while there is nothing to say. */
function fieldProblem(
  value: string,
  index: number,
  focused: boolean,
  expected?: ReadonlyArray<string>,
): string | null {
  const text = value.trim();
  if (!text) return null;
  const word = normalizeRecoveryWord(text);
  if (!word) {
    // While typing, only once the letters can no longer become a list word —
    // "ab" is on its way to "abandon", "abx" is not on its way anywhere.
    if (focused && recoveryWordSuggestions(text, 1).length > 0) return null;
    return recoveryWordNotOnList.message;
  }
  if (expected && !focused && word !== expected[index]) {
    return recoveryWordMismatch(index + 1).message;
  }
  return null;
}

export function RecoveryWordInputs({
  values,
  onChange,
  expected,
  disabled,
  onSubmit,
}: {
  values: string[];
  onChange: (next: string[]) => void;
  /** Typing them back: each field accepts only the word shown at its position. */
  expected?: ReadonlyArray<string>;
  disabled?: boolean;
  /** The last field's return key, once every field is complete. */
  onSubmit?: () => void;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const inputs = useRef<(PrivateTextInputRef | null)[]>([]);
  const [focused, setFocused] = useState<number | null>(null);

  const setAt = useCallback(
    (index: number, text: string) => {
      const next = values.slice();
      next[index] = text;
      onChange(next);
    },
    [values, onChange],
  );

  const advance = useCallback((index: number) => {
    if (index + 1 < RECOVERY_WORD_COUNT) inputs.current[index + 1]?.focus();
    else inputs.current[index]?.blur();
  }, []);

  const accept = useCallback(
    (index: number, word: string) => {
      setAt(index, word);
      advance(index);
    },
    [setAt, advance],
  );

  const onSubmitEditing = useCallback(
    (index: number) => {
      const word = normalizeRecoveryWord(values[index]);
      if (word) {
        setAt(index, word);
        if (index + 1 === RECOVERY_WORD_COUNT && onSubmit) {
          inputs.current[index]?.blur();
          onSubmit();
          return;
        }
        advance(index);
        return;
      }
      // Not a whole word yet: one suggestion left means the letters already
      // say which word it is.
      const only = recoveryWordSuggestions(values[index], 2);
      if (only.length === 1) accept(index, only[0]);
    },
    [values, setAt, advance, accept, onSubmit],
  );

  const suggestions =
    focused !== null && !normalizeRecoveryWord(values[focused])
      ? recoveryWordSuggestions(values[focused], 4)
      : [];

  return (
    <View>
      {values.map((value, index) => {
        const problem = fieldProblem(value, index, focused === index, expected);
        const done =
          !problem &&
          !!normalizeRecoveryWord(value) &&
          (!expected || normalizeRecoveryWord(value) === expected[index]);
        return (
          <View key={index} style={styles.field}>
            <View
              style={[
                styles.inputRow,
                {
                  borderColor: problem
                    ? theme.colors.error
                    : focused === index || done
                      ? theme.colors.accent
                      : theme.colors.border,
                },
              ]}
            >
              <Text style={styles.index}>{index + 1}</Text>
              <PrivateTextInput
                ref={el => {
                  inputs.current[index] = el;
                }}
                style={styles.input}
                value={value}
                onChangeText={text => setAt(index, text.replace(/\s+/g, ""))}
                onFocus={() => setFocused(index)}
                onBlur={() => setFocused(prev => (prev === index ? null : prev))}
                onSubmitEditing={() => onSubmitEditing(index)}
                editable={!disabled}
                noSuggestions
                // The recovery words: never learned, whatever the "Keyboard
                // suggestions" setting says.
                alwaysPrivate
                autoCapitalize="none"
                keyboardType={Platform.OS === "android" ? "visible-password" : "default"}
                returnKeyType={index + 1 === RECOVERY_WORD_COUNT ? "done" : "next"}
                blurOnSubmit={false}
                maxLength={16}
                placeholder={`Word ${index + 1}`}
                placeholderTextColor={theme.colors.textSecondary}
                accessibilityLabel={`Recovery word ${index + 1}`}
              />
            </View>
            {problem && <Text style={styles.problem}>{problem}</Text>}
            {focused === index && suggestions.length > 0 && (
              <View style={styles.suggestions}>
                {suggestions.map(word => (
                  <Pressable
                    key={word}
                    style={styles.suggestion}
                    onPress={() => accept(index, word)}
                    accessibilityRole="button"
                    accessibilityLabel={`Use ${word}`}
                  >
                    <Text style={styles.suggestionText}>{word}</Text>
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        );
      })}
      <NoDictationHint />
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    field: { marginBottom: 10 },
    inputRow: {
      flexDirection: "row",
      alignItems: "center",
      borderWidth: 1,
      borderRadius: 10,
      backgroundColor: theme.colors.surface,
      paddingHorizontal: 12,
    },
    index: {
      width: 22,
      fontSize: 14,
      fontWeight: "700",
      color: theme.colors.accent,
    },
    input: {
      flex: 1,
      paddingVertical: 12,
      fontSize: 16,
      color: theme.colors.text,
    },
    problem: { fontSize: 13, color: theme.colors.error, marginTop: 4, marginLeft: 4 },
    suggestions: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8 },
    suggestion: {
      borderWidth: 1,
      borderColor: theme.colors.accent,
      borderRadius: 16,
      paddingVertical: 6,
      paddingHorizontal: 14,
    },
    suggestionText: { fontSize: 15, color: theme.colors.accent, fontWeight: "600" },
  });
