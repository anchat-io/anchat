/**
 * NameForm Component
 * Asks for display name during registration (after username step).
 * Has "Use username" shortcut to auto-fill.
 */

import { useTheme } from "@/ui/theme";
import { PrivacyNote } from "./PrivacyNote";
import React, { useMemo, useState } from "react";
import { Text, TouchableOpacity, View, StyleSheet } from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";

interface NameFormProps {
  onSubmit: (displayName: string) => void | Promise<void>;
  username?: string;
}

export function NameForm({ onSubmit, username }: NameFormProps) {
  const [name, setName] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const canSubmit = name.trim().length >= 1 && !isSubmitting;

  const handlePress = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      await onSubmit(name.trim());
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <View style={styles.container}>
      <Text style={styles.label}>What should we call you?</Text>
      <Text style={styles.hint}>This is your display name — visible to friends and in chats.</Text>
      <PrivacyNote for="name" />

      <View style={styles.inputContainer}>
        <PrivateTextInput
          style={styles.input}
          value={name}
          onChangeText={setName}
          placeholder="Your name"
          placeholderTextColor={theme.colors.textSecondary}
          maxLength={32}
          autoCapitalize="words"
          autoFocus
          editable={!isSubmitting}
          selectionColor={theme.colors.primary}
        />
      </View>

      {/* Use username shortcut */}
      {username && name.trim() !== username && !isSubmitting && (
        <TouchableOpacity
          style={styles.useUsernameBtn}
          onPress={() => setName(username)}
          activeOpacity={0.7}
        >
          <Text style={styles.useUsernameText}>Use @{username}</Text>
        </TouchableOpacity>
      )}

      <TouchableOpacity
        style={[styles.button, !canSubmit && styles.buttonDisabled]}
        onPress={handlePress}
        disabled={!canSubmit}
        activeOpacity={0.8}
      >
        {isSubmitting ? (
          <Spinner size={20} tone="onPrimary" />
        ) : (
          <Text style={[styles.buttonText, !canSubmit && styles.buttonTextDisabled]}>Continue</Text>
        )}
      </TouchableOpacity>
    </View>
  );
}

const createStyles = (theme: any) =>
  StyleSheet.create({
    container: {
      flex: 1,
      width: "100%",
      justifyContent: "flex-start",
      alignItems: "center",
      paddingHorizontal: theme.spacing.md,
      paddingTop: 140,
      gap: theme.spacing.md,
    },
    label: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.bold,
      marginBottom: theme.spacing.sm,
      color: theme.colors.text,
    },
    hint: {
      fontSize: theme.typography.fontSize.sm,
      color: theme.colors.textSecondary,
      textAlign: "center",
      lineHeight: 20,
      marginBottom: theme.spacing.sm,
    },
    inputContainer: {
      width: "100%",
    },
    input: {
      width: "100%",
      paddingVertical: theme.spacing.md,
      paddingHorizontal: theme.spacing.md,
      borderRadius: theme.borderRadius.md,
      fontSize: theme.typography.fontSize.md,
      borderWidth: 2,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.backgroundSecondary,
      color: theme.colors.text,
    },
    useUsernameBtn: {
      paddingVertical: 8,
      paddingHorizontal: 16,
      borderRadius: 20,
      backgroundColor: "rgba(10, 132, 255, 0.15)",
    },
    useUsernameText: {
      fontSize: 14,
      fontWeight: "600",
      color: "#0A84FF",
    },
    button: {
      width: "100%",
      paddingVertical: 16,
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.primary,
      alignItems: "center",
    },
    buttonDisabled: {
      opacity: 0.4,
    },
    buttonText: {
      fontSize: 16,
      fontWeight: "600",
      color: "#000000",
    },
    buttonTextDisabled: {
      opacity: 0.6,
    },
  });
