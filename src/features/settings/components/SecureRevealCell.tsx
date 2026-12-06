/**
 * SecureRevealCell — a numbered cell that hides its value until tapped.
 * Used by the recovery-phrase screen for word-by-word reveal so a quick
 * over-the-shoulder glance only sees a single word at a time.
 *
 * The actual word is passed in via prop (not stored long-term). Parent
 * is responsible for keeping the source-of-truth in a useRef.
 */

import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useTheme } from "@/ui/theme";

interface Props {
  index: number;
  word: string;
  /** ms to keep the word visible after a tap. Default 5s. */
  revealMs?: number;
}

export function SecureRevealCell({ index, word, revealMs = 5_000 }: Props) {
  const { theme } = useTheme();
  const { colors } = theme;
  const [shown, setShown] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const onPress = () => {
    setShown(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setShown(false), revealMs);
  };

  return (
    <Pressable
      onPress={onPress}
      style={[styles.cell, { borderColor: colors.border, backgroundColor: colors.surface }]}
      accessibilityLabel={shown ? `word ${index}: ${word}` : `word ${index}, tap to reveal`}
    >
      <Text style={[styles.indexLabel, { color: colors.textSecondary }]}>{index}.</Text>
      {shown ? (
        <Text style={[styles.wordText, { color: colors.text }]}>{word}</Text>
      ) : (
        <View style={[styles.placeholder, { backgroundColor: colors.textSecondary }]} />
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  cell: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    borderRadius: 8,
    minHeight: 44,
    width: "48%",
    marginBottom: 8,
  },
  indexLabel: {
    fontSize: 12,
    fontWeight: "600",
    marginRight: 8,
    minWidth: 20,
  },
  wordText: {
    fontSize: 14,
    fontWeight: "500",
  },
  placeholder: {
    flex: 1,
    height: 14,
    borderRadius: 4,
    opacity: 0.35,
  },
});
