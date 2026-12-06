/**
 * SignupNoticeStep Component
 * "Create account" lands here first: what signup will show and what
 * to have ready, before anything is made. Cancel / Continue.
 */

import { useTheme } from "@/ui/theme";
import React, { useMemo } from "react";
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  SIGNUP_NOTICE_CANCEL_LABEL,
  SIGNUP_NOTICE_CONTINUE_LABEL,
  SIGNUP_NOTICE_INTRO,
  SIGNUP_NOTICE_POINTS,
  SIGNUP_NOTICE_TITLE,
} from "../services/signupNotice";

interface SignupNoticeStepProps {
  onCancel: () => void;
  onContinue: () => void;
}

export default function SignupNoticeStep({ onCancel, onContinue }: SignupNoticeStepProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: { flex: 1, backgroundColor: theme.colors.background },
        content: {
          flexGrow: 1,
          paddingHorizontal: theme.spacing.md,
          paddingTop: insets.top + theme.spacing.lg,
          paddingBottom: Math.max(insets.bottom, theme.spacing.lg),
          justifyContent: "center",
        },
        title: {
          fontSize: theme.typography.fontSize.lg,
          fontWeight: theme.typography.fontWeight.bold,
          color: theme.colors.text,
          textAlign: "center",
          marginBottom: theme.spacing.md,
        },
        intro: {
          fontSize: theme.typography.fontSize.md,
          color: theme.colors.textSecondary,
          lineHeight: 22,
          textAlign: "center",
          marginBottom: theme.spacing.lg,
        },
        points: {
          backgroundColor: "rgba(255,255,255,0.03)",
          borderWidth: 1,
          borderColor: "rgba(255,255,255,0.08)",
          borderRadius: theme.borderRadius.md,
          padding: theme.spacing.md,
          gap: theme.spacing.md,
          marginBottom: theme.spacing.lg,
        },
        pointRow: { flexDirection: "row", gap: theme.spacing.sm },
        bullet: {
          fontSize: theme.typography.fontSize.md,
          color: theme.colors.primary,
          lineHeight: 22,
        },
        pointText: {
          flex: 1,
          fontSize: theme.typography.fontSize.md,
          color: theme.colors.text,
          lineHeight: 22,
        },
        bold: { fontWeight: theme.typography.fontWeight.bold },
        buttons: { flexDirection: "row", gap: theme.spacing.sm },
        cancelButton: {
          flex: 1,
          paddingVertical: theme.spacing.md,
          borderRadius: theme.borderRadius.md,
          alignItems: "center",
          borderWidth: 1,
          borderColor: "rgba(255,255,255,0.18)",
        },
        cancelText: {
          fontSize: theme.typography.fontSize.md,
          fontWeight: theme.typography.fontWeight.bold,
          color: theme.colors.text,
        },
        continueButton: {
          flex: 1,
          paddingVertical: theme.spacing.md,
          borderRadius: theme.borderRadius.md,
          alignItems: "center",
          backgroundColor: theme.colors.primary,
        },
        // Dark text on the coloured surface, as every onboarding button has it.
        continueText: {
          fontSize: theme.typography.fontSize.md,
          fontWeight: theme.typography.fontWeight.bold,
          color: "#000",
        },
      }),
    [theme, insets.top, insets.bottom],
  );

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      <Text style={styles.title}>{SIGNUP_NOTICE_TITLE}</Text>
      <Text style={styles.intro}>{SIGNUP_NOTICE_INTRO}</Text>

      <View style={styles.points}>
        {SIGNUP_NOTICE_POINTS.map((parts, i) => (
          <View key={i} style={styles.pointRow}>
            <Text style={styles.bullet}>{"•"}</Text>
            <Text style={styles.pointText}>
              {parts.map((part, j) => (
                <Text key={j} style={part.bold ? styles.bold : undefined}>
                  {part.text}
                </Text>
              ))}
            </Text>
          </View>
        ))}
      </View>

      <View style={styles.buttons}>
        <TouchableOpacity style={styles.cancelButton} onPress={onCancel} activeOpacity={0.8}>
          <Text style={styles.cancelText}>{SIGNUP_NOTICE_CANCEL_LABEL}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.continueButton} onPress={onContinue} activeOpacity={0.8}>
          <Text style={styles.continueText}>{SIGNUP_NOTICE_CONTINUE_LABEL}</Text>
        </TouchableOpacity>
      </View>
    </ScrollView>
  );
}
