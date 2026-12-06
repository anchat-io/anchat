/**
 * One card of the "Set up your phone" step: what it is, why, where
 * it stands, and the buttons. Presentational; the cards that know their
 * permission are in SetupCardViews.tsx.
 */
import React from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";

import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol/IconSymbol";
import { useTheme } from "@/ui/theme";

type AppTheme = ReturnType<typeof useTheme>["theme"];

export interface SetupCardButton {
  label: string;
  onPress: () => void;
  /** The quiet button: a "Not now" never carries the primary fill. */
  quiet?: boolean;
}

interface Props {
  icon: IconSymbolName;
  label: string;
  why: string;
  /** Where it stands, in words; the card's one line of result. */
  note: string | null;
  granted: boolean;
  busy: boolean;
  buttons: SetupCardButton[];
}

export function SetupCard({ icon, label, why, note, granted, busy, buttons }: Props) {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <IconSymbol name={icon} size={22} color={theme.colors.primary} />
        <Text style={styles.label}>{label}</Text>
        {granted ? (
          <IconSymbol name="checkmark.circle.fill" size={20} color={theme.colors.success} />
        ) : null}
      </View>
      <Text style={styles.why}>{why}</Text>
      {note ? <Text style={styles.note}>{note}</Text> : null}
      {buttons.length > 0 ? (
        <View style={styles.buttons}>
          {buttons.map(button => (
            <TouchableOpacity
              key={button.label}
              style={button.quiet ? styles.quiet : styles.primary}
              onPress={button.onPress}
              disabled={busy}
              activeOpacity={0.8}
            >
              <Text style={button.quiet ? styles.quietText : styles.primaryText}>
                {button.label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    card: {
      borderRadius: 14,
      borderWidth: 1,
      padding: 16,
      marginBottom: 12,
      backgroundColor: theme.colors.surface,
      borderColor: theme.colors.border,
    },
    head: { flexDirection: "row", alignItems: "center", gap: 10, marginBottom: 6 },
    label: { flex: 1, fontSize: 16, fontWeight: "600", color: theme.colors.text },
    why: { fontSize: 14, lineHeight: 20, color: theme.colors.textSecondary },
    note: { fontSize: 13, lineHeight: 18, marginTop: 8, color: theme.colors.textSecondary },
    buttons: { flexDirection: "row", gap: 10, marginTop: 12 },
    primary: {
      flex: 1,
      borderRadius: 10,
      paddingVertical: 11,
      alignItems: "center",
      backgroundColor: theme.colors.primary,
    },
    // Dark text on the coloured surface: never white on a coloured fill.
    primaryText: { fontSize: 15, fontWeight: "600", color: theme.colors.background },
    quiet: { flex: 1, paddingVertical: 11, alignItems: "center" },
    quietText: { fontSize: 15, color: theme.colors.textSecondary },
  });
