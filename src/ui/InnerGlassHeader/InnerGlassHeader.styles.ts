import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      zIndex: 100,
      paddingHorizontal: 16,
      paddingVertical: 12,
      backgroundColor: "transparent",
    },
    headerContent: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 12,
    },
    glassButton: {
      borderRadius: 30,
      overflow: "hidden",
      minWidth: 44,
      minHeight: 44,
    },
    backButtonContainer: {
      overflow: "hidden",
      borderRadius: 30,
      minWidth: 44,
      minHeight: 44,
      display: "flex",
      justifyContent: "center",
      alignItems: "center",
    },
    backButton: {
      padding: 8,
      justifyContent: "center",
      alignItems: "center",
    },
    title: {
      fontSize: theme.typography.fontSize.lg,
      fontWeight: theme.typography.fontWeight.bold as any,
      color: theme.colors.text,
    },
    glassContent: {
      borderRadius: 30,
      overflow: "hidden",
      display: "flex",
      justifyContent: "center",
      alignItems: "center",
      minHeight: 44,
      paddingHorizontal: 20,
    },
    fallbackButton: {
      backgroundColor: theme.colors.surface,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    // On a cover, where the phone has no liquid glass: the chat header's own surfaces.
    coverButtonAndroid: {
      backgroundColor: "rgba(40, 40, 40, 0.95)",
    },
    coverButtonBlur: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
    },
    // Beside the back button, left-aligned, giving way before the screen's edge.
    coverTitleSlot: {
      flex: 1,
      minWidth: 0,
      alignItems: "flex-start",
    },
    fallbackContent: {
      backgroundColor: theme.colors.surface,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
  });
