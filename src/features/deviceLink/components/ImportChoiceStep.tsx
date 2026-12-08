/**
 * "I already have an account" (the new phone): two ways in, the
 * scan listed first. "Type your recovery phrase" is the existing typed restore,
 * unchanged (`RestoreMnemonicStep`).
 */

import React, { useMemo } from "react";
import { StyleSheet, Text, TouchableOpacity, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";

type AppTheme = ReturnType<typeof useTheme>["theme"];

export default function ImportChoiceStep({
  onScan,
  onTypePhrase,
  onBack,
}: {
  onScan: () => void;
  onTypePhrase: () => void;
  onBack: () => void;
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  // The login scroll view gives its steps no height: the screen's own height
  // is what centres the choice.
  const { height } = useWindowDimensions();
  const styles = useMemo(
    () => makeStyles(theme, insets.top, insets.bottom, height),
    [theme, insets.top, insets.bottom, height],
  );
  return (
    <View style={styles.container}>
      <Text style={styles.title}>I already have an account</Text>
      <Text style={styles.subtitle}>Choose how to bring it to this phone.</Text>

      <TouchableOpacity
        style={[styles.option, styles.optionRecommended]}
        onPress={onScan}
        activeOpacity={0.85}
        accessibilityRole="button"
        accessibilityLabel="Scan a code from your other device"
      >
        <View style={[styles.iconWrap, styles.iconWrapRecommended]}>
          <IconSymbol name="qrcode" size={22} color="#000" />
        </View>
        <View style={styles.optionText}>
          <Text style={styles.badge}>RECOMMENDED</Text>
          <Text style={styles.optionTitle}>Scan a code from your other device</Text>
          <Text style={styles.optionBody}>
            On your other phone: Settings → My devices → Link a new device.
          </Text>
        </View>
        <IconSymbol name="chevron.right" size={16} color={theme.colors.textSecondary} />
      </TouchableOpacity>

      <TouchableOpacity
        style={styles.option}
        onPress={onTypePhrase}
        activeOpacity={0.85}
        accessibilityRole="button"
        accessibilityLabel="Type your recovery phrase"
      >
        <View style={styles.iconWrap}>
          <IconSymbol name="key.fill" size={20} color={theme.colors.text} />
        </View>
        <View style={styles.optionText}>
          <Text style={styles.optionTitle}>Type your recovery phrase</Text>
          <Text style={styles.optionBody}>
            Your 12 words. One of your devices approves this phone.
          </Text>
        </View>
        <IconSymbol name="chevron.right" size={16} color={theme.colors.textSecondary} />
      </TouchableOpacity>

      <TouchableOpacity
        onPress={onBack}
        activeOpacity={0.7}
        accessibilityRole="button"
        style={styles.backButton}
      >
        <IconSymbol name="chevron.left" size={16} color={theme.colors.text} />
        <Text style={styles.back}>Back</Text>
      </TouchableOpacity>
    </View>
  );
}

const makeStyles = (theme: AppTheme, insetTop: number, insetBottom: number, height: number) =>
  StyleSheet.create({
    container: {
      minHeight: height,
      justifyContent: "center",
      paddingHorizontal: 20,
      paddingTop: insetTop + 24,
      paddingBottom: Math.max(insetBottom, 24),
      gap: 14,
    },
    title: {
      fontSize: 24,
      fontWeight: "700",
      color: theme.colors.text,
      textAlign: "center",
    },
    subtitle: {
      fontSize: 15,
      lineHeight: 21,
      color: theme.colors.textSecondary,
      textAlign: "center",
      marginBottom: 14,
    },
    option: {
      flexDirection: "row",
      alignItems: "center",
      gap: 14,
      padding: 16,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: "rgba(255,255,255,0.12)",
      backgroundColor: "rgba(255,255,255,0.03)",
    },
    optionRecommended: {
      borderColor: theme.colors.primary,
      backgroundColor: "rgba(255,255,255,0.05)",
    },
    iconWrap: {
      width: 44,
      height: 44,
      borderRadius: 12,
      alignItems: "center",
      justifyContent: "center",
      backgroundColor: "rgba(255,255,255,0.08)",
    },
    iconWrapRecommended: { backgroundColor: theme.colors.primary },
    optionText: { flex: 1, gap: 4 },
    badge: {
      fontSize: 11,
      fontWeight: "700",
      letterSpacing: 0.8,
      color: theme.colors.primary,
    },
    optionTitle: { fontSize: 16, fontWeight: "700", color: theme.colors.text },
    optionBody: { fontSize: 13, lineHeight: 18, color: theme.colors.textSecondary },
    backButton: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      alignSelf: "center",
      gap: 6,
      paddingVertical: 12,
      paddingHorizontal: 24,
      minWidth: 120,
      marginTop: theme.spacing.md,
      borderWidth: 1,
      borderColor: "rgba(255,255,255,0.25)",
      borderRadius: theme.borderRadius.md,
    },
    back: {
      color: theme.colors.text,
      fontSize: theme.typography.fontSize.md,
      fontWeight: theme.typography.fontWeight.bold,
    },
  });
