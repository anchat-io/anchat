/**
 * BioForm Component
 * Optional bio input during registration.
 */

import { useTheme } from "@/ui/theme";
import { PrivacyNote } from "./PrivacyNote";
import { BIO_MAX_LENGTH } from "@/shared/constants/profileLimits";
import React, { useMemo, useState } from "react";
import { Text, TouchableOpacity, View, StyleSheet } from "react-native";
import { Spinner } from "@/ui/motion";
import { PrivateTextInput } from "@/ui/PrivateTextInput";

interface BioFormProps {
  onSubmit: (bio: string) => void | Promise<void>;
}

export function BioForm({ onSubmit }: BioFormProps) {
  const [bio, setBio] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const handlePress = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      await onSubmit(bio.trim());
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <View style={styles.container}>
      <Text style={styles.label}>About You</Text>
      <Text style={styles.hint}>Write a short bio (optional)</Text>
      <PrivacyNote for="bio" />

      <View style={styles.inputContainer}>
        <PrivateTextInput
          style={styles.input}
          value={bio}
          onChangeText={setBio}
          placeholder="Tell us about yourself..."
          placeholderTextColor={theme.colors.textSecondary}
          maxLength={BIO_MAX_LENGTH}
          multiline
          autoFocus
          editable={!isSubmitting}
          selectionColor={theme.colors.primary}
        />
        <Text style={styles.charCount}>{BIO_MAX_LENGTH - bio.length} remaining</Text>
      </View>

      <TouchableOpacity
        style={[styles.button, isSubmitting && styles.buttonDisabled]}
        onPress={handlePress}
        disabled={isSubmitting}
        activeOpacity={0.8}
      >
        {isSubmitting ? (
          <Spinner size={20} tone="onPrimary" />
        ) : (
          <Text style={styles.buttonText}>{bio.trim() ? "Continue" : "Skip"}</Text>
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
      color: theme.colors.text,
    },
    hint: {
      fontSize: theme.typography.fontSize.sm,
      color: theme.colors.textSecondary,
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
      minHeight: 100,
      maxHeight: 200,
      textAlignVertical: "top",
    },
    charCount: {
      fontSize: 12,
      fontWeight: "500",
      color: theme.colors.textSecondary,
      textAlign: "right",
      marginTop: 6,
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
  });
