/**
 * The app's small confirmation toast (lifted from the
 * wallet's): "Address copied", "Lena can ask to join again". It says that
 * something the person just did worked, and goes by itself; it never carries an
 * error (those are alerts or the screen's own notices).
 *
 * A toast whose text carries a person's name (the unban's) is shown with
 * `{ shielded: true }`: its text sits inside a `PrivacyShield` kind "text", as the
 * name does on the row it came from.
 *
 * One toast at a time: a new one replaces the one shown, and its timer starts
 * again. The toast enters and leaves with the motion presets (reduced motion: a
 * fade).
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { PrivacyShield } from "@/features/touchReveal";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { useTheme } from "@/ui/theme";
import { rowEntering, rowExiting, useReducedMotion } from "@/ui/motion";

/** How long a toast stays readable (not an animation: the time on screen). */
const TOAST_VISIBLE_MS = 1500;

export interface ToastState {
  id: number;
  text: string;
  /** The text names a person: drawn inside a PrivacyShield kind "text". */
  shielded: boolean;
}

/** The toast's state and the call that shows one; the timer is cleared on unmount. */
export function useToast(): {
  toast: ToastState | null;
  showToast: (text: string, options?: { shielded: boolean }) => void;
} {
  const [toast, setToast] = useState<ToastState | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextId = useRef(0);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const showToast = useCallback((text: string, options?: { shielded: boolean }) => {
    if (timer.current) clearTimeout(timer.current);
    nextId.current += 1;
    setToast({ id: nextId.current, text, shielded: options?.shielded ?? false });
    timer.current = setTimeout(() => {
      timer.current = null;
      setToast(null);
    }, TOAST_VISIBLE_MS);
  }, []);

  return { toast, showToast };
}

/**
 * Drawn centred under the screen's header: `belowHeader` points under the safe
 * area's top (the wallet's screens: 72).
 */
export function Toast({ toast, belowHeader }: { toast: ToastState | null; belowHeader: number }) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  return (
    <View style={[styles.host, { top: insets.top + belowHeader }]} pointerEvents="none">
      {toast && (
        <Animated.View
          key={toast.id}
          entering={rowEntering(reduced)}
          exiting={rowExiting(reduced)}
          style={[styles.toast, { backgroundColor: theme.colors.surface }]}
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
        >
          <IconSymbol name="checkmark" size={13} color={theme.colors.success} />
          {toast.shielded ? (
            <PrivacyShield kind="text">
              <Text style={[styles.text, { color: theme.colors.text }]}>{toast.text}</Text>
            </PrivacyShield>
          ) : (
            <Text style={[styles.text, { color: theme.colors.text }]}>{toast.text}</Text>
          )}
        </Animated.View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    position: "absolute",
    left: 0,
    right: 0,
    alignItems: "center",
    zIndex: 200,
  },
  toast: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(255,255,255,0.14)",
  },
  text: {
    fontSize: 13,
    fontWeight: "600",
  },
});
