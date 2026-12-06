/**
 * The frame every admission screen is drawn in: a title, a few plain
 * sentences, and at most a couple of actions. Shared so the genesis, join and
 * recovery screens read as one flow, and so each one only says what differs.
 */

import React, { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import { SafeAreaView } from "react-native-safe-area-context";

import { useTheme } from "@/ui/theme";

type AppTheme = ReturnType<typeof useTheme>["theme"];

/** Room kept between the focused field and the keyboard — for the word suggestions under it. */
const KEYBOARD_GAP = 96;

export function AdmissionScreen({ title, children }: { title: string; children: React.ReactNode }) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  return (
    <SafeAreaView style={styles.safeArea}>
      {/* Scrolls the focused field above the keyboard on both platforms. The
          app is edge-to-edge on Android, where the window no longer resizes
          for the keyboard — a plain ScrollView left the last recovery word
          under it with nothing to scroll to. */}
      <KeyboardAwareScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        bottomOffset={KEYBOARD_GAP}
      >
        <Text style={styles.title}>{title}</Text>
        {children}
      </KeyboardAwareScrollView>
    </SafeAreaView>
  );
}

export function AdmissionBody({
  children,
  tone = "normal",
}: {
  children: React.ReactNode;
  tone?: "normal" | "warning" | "error";
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const color =
    tone === "error"
      ? theme.colors.error
      : tone === "warning"
        ? theme.colors.warning
        : theme.colors.textSecondary;
  return <Text style={[styles.body, { color }]}>{children}</Text>;
}

export function AdmissionButton({
  label,
  onPress,
  kind = "primary",
  disabled,
  busy,
}: {
  label: string;
  onPress: () => void;
  kind?: "primary" | "secondary" | "quiet";
  disabled?: boolean;
  busy?: boolean;
}) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  const off = disabled || busy;
  return (
    <Pressable
      style={({ pressed }) => [
        kind === "primary"
          ? styles.primary
          : kind === "secondary"
            ? styles.secondary
            : styles.quiet,
        pressed && !off && styles.pressed,
        off && styles.disabled,
      ]}
      onPress={onPress}
      disabled={off}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!off, busy: !!busy }}
    >
      {busy ? (
        <Spinner size={20} tone={kind === "primary" ? "onPrimary" : "brand"} />
      ) : (
        <Text
          style={
            kind === "primary"
              ? styles.primaryText
              : kind === "secondary"
                ? styles.secondaryText
                : styles.quietText
          }
        >
          {label}
        </Text>
      )}
    </Pressable>
  );
}

/** A step the user waits on: a spinner and what is happening. */
export function AdmissionWorking({ label }: { label: string }) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  return (
    <View style={styles.working}>
      <Spinner size={36} tone="brand" />
      <Text style={styles.workingText}>{label}</Text>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    safeArea: { flex: 1 },
    content: {
      flexGrow: 1,
      justifyContent: "center",
      paddingHorizontal: 24,
      paddingVertical: 32,
    },
    title: {
      fontSize: 22,
      fontWeight: "600",
      color: theme.colors.text,
      marginBottom: 12,
      textAlign: "center",
    },
    body: {
      fontSize: 16,
      marginBottom: 16,
      textAlign: "center",
      lineHeight: 24,
    },
    primary: {
      backgroundColor: theme.colors.primary,
      paddingVertical: 14,
      paddingHorizontal: 32,
      borderRadius: 24,
      alignItems: "center",
      marginTop: 12,
    },
    primaryText: { color: theme.colors.background, fontSize: 16, fontWeight: "700" },
    secondary: {
      backgroundColor: "transparent",
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
      paddingVertical: 12,
      paddingHorizontal: 32,
      borderRadius: 24,
      alignItems: "center",
      marginTop: 12,
    },
    secondaryText: { color: theme.colors.primary, fontSize: 16, fontWeight: "700" },
    // Quieter than the buttons above it, but plainly something to tap
    //the app's colour, weight, an underline, and a press.
    quiet: { paddingVertical: 12, paddingHorizontal: 16, alignItems: "center", marginTop: 8 },
    quietText: {
      color: theme.colors.primary,
      fontSize: 15,
      fontWeight: "600",
      textDecorationLine: "underline",
    },
    pressed: { opacity: 0.6 },
    disabled: { opacity: 0.5 },
    working: { alignItems: "center", paddingVertical: 24, gap: 16 },
    workingText: {
      fontSize: 16,
      color: theme.colors.textSecondary,
      textAlign: "center",
    },
  });
