/**
 * The privacy advice under each profile step of signup: a name,
 * a bio and a photo are what others see of the account, so the steps that ask
 * for them say plainly not to give real ones — and that it can be changed
 * later, so nobody feels locked into a choice made at signup.
 */

import React, { useMemo } from "react";
import { StyleSheet, Text } from "react-native";

import { useTheme } from "@/ui/theme";

/** What each step asks for, and so what the advice names. */
type PrivacyNoteFor = "username" | "name" | "bio" | "photo";

const ADVICE: Record<PrivacyNoteFor, string> = {
  username: "For your privacy, we recommend not using your real name.",
  name: "For your privacy, we recommend not using your real name.",
  bio: "For your privacy, we recommend not sharing anything that identifies you.",
  photo: "For your privacy, we recommend not using a photo of yourself.",
};

export function PrivacyNote({ for: step }: { for: PrivacyNoteFor }) {
  const { theme } = useTheme();
  const styles = useMemo(() => makeStyles(theme), [theme]);
  return (
    <Text style={styles.note} accessibilityRole="text">
      {ADVICE[step]} You can change this later in the app.
    </Text>
  );
}

const makeStyles = (theme: ReturnType<typeof useTheme>["theme"]) =>
  StyleSheet.create({
    note: {
      fontSize: theme.typography.fontSize.sm,
      color: theme.colors.textSecondary,
      textAlign: "center",
      lineHeight: 20,
      marginBottom: theme.spacing.md,
      fontStyle: "italic",
    },
  });
