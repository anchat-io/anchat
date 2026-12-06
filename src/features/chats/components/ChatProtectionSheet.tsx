/**
 * What this chat protects: the short sheet a tap on
 * the in-chat encryption notice opens, for every kind of chat — a direct message, a
 * private group, a public group (a room is its group's kind).
 *
 * Every word comes from `chatProtectionCopy` (`@/shared/chatProtectionCopy`), where
 * each sentence is tied to the code that makes it true and the spec reads them all.
 * Nothing here is written as text of its own.
 *
 * A DM's sheet also holds "Verify this contact", which the notice opened directly
 * before the sheet existed: the key check stays one tap further, never gone. A group
 * offers none — membership there is not a pairwise fact (see `EncryptionNotice`).
 *
 * Built on LockAwareModal, so it hides itself under the app lock.
 */
import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { chatProtectionCopy, type ChatProtectionKind } from "@/shared/chatProtectionCopy";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { useTheme, type Theme } from "@/ui/theme";

const SCRIM = "rgba(0, 0, 0, 0.6)";

interface Props {
  visible: boolean;
  kind: ChatProtectionKind;
  /** A DM's peer, when a name is known; never a placeholder drawn as a name. */
  peerName?: string | null;
  /** A DM's key check. Omitted for a group, and for a DM whose peer is not known yet. */
  onVerifyPress?: () => void;
  onClose: () => void;
}

export function ChatProtectionSheet({ visible, kind, peerName, onVerifyPress, onClose }: Props) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = React.useMemo(() => createStyles(theme), [theme]);
  const copy = chatProtectionCopy(kind, { peerName });
  const verify = copy.verifyLabel && onVerifyPress ? copy.verifyLabel : null;

  return (
    <LockAwareModal
      visible={visible}
      transparent
      animationType="slide"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={styles.root}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={copy.closeLabel}
        />
        <View
          style={[styles.sheet, { paddingBottom: theme.spacing.lg + insets.bottom }]}
          accessibilityViewIsModal
        >
          <Text style={styles.kind}>{copy.kindLabel}</Text>
          <Text style={styles.title}>{copy.title}</Text>
          {copy.lines.map(line => (
            <View key={line.text} style={styles.lineRow}>
              <IconSymbol name={line.icon} size={16} color={theme.colors.success} />
              <Text style={styles.line}>{line.text}</Text>
            </View>
          ))}
          {verify && onVerifyPress ? (
            <Pressable
              style={[styles.button, { backgroundColor: theme.colors.primary }]}
              onPress={() => {
                onClose();
                onVerifyPress();
              }}
              accessibilityRole="button"
            >
              <Text style={[styles.buttonText, { color: theme.colors.background }]}>{verify}</Text>
            </Pressable>
          ) : null}
          <Pressable style={styles.secondary} onPress={onClose} accessibilityRole="button">
            <Text style={styles.secondaryText}>{copy.closeLabel}</Text>
          </Pressable>
        </View>
      </View>
    </LockAwareModal>
  );
}

const createStyles = (theme: Theme) =>
  StyleSheet.create({
    root: {
      flex: 1,
      justifyContent: "flex-end",
      backgroundColor: SCRIM,
    },
    sheet: {
      borderTopLeftRadius: theme.borderRadius.xl,
      borderTopRightRadius: theme.borderRadius.xl,
      borderWidth: 1,
      borderBottomWidth: 0,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface,
      paddingTop: theme.spacing.lg,
      paddingHorizontal: theme.spacing.lg,
    },
    kind: {
      fontSize: 12,
      fontWeight: "700",
      letterSpacing: 0.4,
      textTransform: "uppercase",
      color: theme.colors.textSecondary,
      textAlign: "center",
      marginBottom: theme.spacing.xs,
    },
    title: {
      fontSize: 17,
      fontWeight: "700",
      color: theme.colors.text,
      textAlign: "center",
      marginBottom: theme.spacing.md,
    },
    lineRow: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 10,
      marginBottom: theme.spacing.sm,
    },
    line: {
      flex: 1,
      fontSize: 14,
      lineHeight: 20,
      color: theme.colors.text,
    },
    button: {
      marginTop: theme.spacing.md,
      borderRadius: theme.borderRadius.md,
      paddingVertical: 12,
      alignItems: "center",
    },
    buttonText: {
      fontSize: 15,
      fontWeight: "700",
    },
    secondary: {
      marginTop: theme.spacing.sm,
      paddingVertical: 12,
      alignItems: "center",
    },
    secondaryText: {
      fontSize: 15,
      fontWeight: "600",
      color: theme.colors.textSecondary,
    },
  });
