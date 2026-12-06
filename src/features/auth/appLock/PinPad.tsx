/**
 * PinPad — reusable numeric PIN entry. Used by the lock screen
 * (unlock) and Settings (set / confirm / change). 4- or 6-digit aware.
 *
 * Manages its OWN entry buffer and calls onComplete(pin) when `length` digits
 * are entered, then clears. The parent decides success/failure and flips the
 * `error` prop to shake + flash the dots (a wrong PIN). Haptics: light on each
 * key, error on a wrong entry.
 *
 * The row above the keys holds the dots, or the spinner while the PIN is
 * checked: one slot of a fixed height (`PIN_INDICATOR_HEIGHT`), so the keys never
 * move when one replaces the other (PinSlot.tsx).
 */

import React, { useCallback, useEffect, useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import * as Haptics from "expo-haptics";
import { useTheme } from "@/ui/theme";
import { PinSlot } from "./PinSlot";
import { PIN_INDICATOR_HEIGHT } from "./pinSlotLayout";

interface PinPadProps {
  length: 4 | 6;
  onComplete: (pin: string) => void;
  /** Flip to true to signal a wrong entry — shakes + flashes, then self-clears. */
  error?: boolean;
  onErrorHandled?: () => void;
  disabled?: boolean;
  /** True while the parent is checking the PIN (Argon2id and the hardware key,
   *  off the JS thread) — shows a spinner in place of the dots and disables the keys. */
  busy?: boolean;
}

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"] as const;

export function PinPad({ length, onComplete, error, onErrorHandled, disabled, busy }: PinPadProps) {
  const { theme } = useTheme();
  const [buffer, setBuffer] = useState("");
  const shake = useSharedValue(0);

  const press = useCallback(
    (k: string) => {
      if (disabled || busy) return;
      if (k === "del") {
        setBuffer(b => b.slice(0, -1));
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
        return;
      }
      if (k === "") return;
      setBuffer(b => (b.length >= length ? b : b + k));
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    },
    [disabled, busy, length],
  );

  // Fire onComplete once the buffer fills. Cleared immediately so a re-entry
  // starts fresh; the parent flips `error` if it was wrong.
  useEffect(() => {
    if (buffer.length === length) {
      const pin = buffer;
      setBuffer("");
      onComplete(pin);
    }
  }, [buffer, length, onComplete]);

  // Wrong entry → shake + error haptic, then tell the parent we've handled it.
  useEffect(() => {
    if (!error) return;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    shake.value = withSequence(
      withTiming(-10, { duration: 50 }),
      withTiming(10, { duration: 50 }),
      withTiming(-6, { duration: 50 }),
      withTiming(6, { duration: 50 }),
      withTiming(0, { duration: 50 }),
    );
    const t = setTimeout(() => onErrorHandled?.(), 300);
    return () => clearTimeout(t);
  }, [error, shake, onErrorHandled]);

  const dotsStyle = useAnimatedStyle(() => ({ transform: [{ translateX: shake.value }] }));

  const styles = StyleSheet.create({
    container: { alignItems: "center", width: "100%" },
    indicator: { marginBottom: 40 },
    dots: { flexDirection: "row", gap: 18 },
    dot: {
      width: 14,
      height: 14,
      borderRadius: 7,
      borderWidth: 1.5,
      borderColor: error ? theme.colors.error : theme.colors.textSecondary,
    },
    dotFilled: {
      backgroundColor: error ? theme.colors.error : theme.colors.primary,
      borderColor: error ? theme.colors.error : theme.colors.primary,
    },
    grid: { width: 300, flexDirection: "row", flexWrap: "wrap", justifyContent: "center" },
    key: {
      width: 88,
      height: 76,
      alignItems: "center",
      justifyContent: "center",
    },
    keyText: { fontSize: 30, fontWeight: "400", color: theme.colors.text },
  });

  return (
    <View style={styles.container}>
      <PinSlot height={PIN_INDICATOR_HEIGHT} style={styles.indicator}>
        {busy ? (
          <Spinner size={20} tone="brand" />
        ) : (
          <Animated.View style={[styles.dots, dotsStyle]}>
            {Array.from({ length }).map((_, i) => (
              <View key={i} style={[styles.dot, i < buffer.length && styles.dotFilled]} />
            ))}
          </Animated.View>
        )}
      </PinSlot>
      <View style={styles.grid}>
        {KEYS.map((k, i) => (
          <TouchableOpacity
            key={i}
            style={styles.key}
            onPress={() => press(k)}
            disabled={disabled || busy || k === ""}
            activeOpacity={k === "" ? 1 : 0.6}
          >
            <Text style={styles.keyText}>{k === "del" ? "⌫" : k}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );
}
