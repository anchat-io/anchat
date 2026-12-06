/**
 * FloatingSearchBar styles — kept in a separate module (the repo convention) so
 * usage tracking works and the styles read the theme.
 */
import { StyleSheet, Platform } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    overlay: {
      position: "absolute",
      bottom: 0,
      left: 0,
      right: 0,
      zIndex: 20,
    },
    glass: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: "rgba(255,255,255,0.1)",
    },
    glassOnly: {
      borderRadius: 16,
      margin: theme.spacing.sm,
    },
    content: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: theme.spacing.md,
      paddingVertical: 10,
      gap: 10,
    },
    inputWrapper: {
      flex: 1,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "rgba(255,255,255,0.12)",
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: Platform.OS === "android" ? 8 : 10,
      gap: 8,
    },
    input: {
      flex: 1,
      fontSize: 17,
      color: "#fff",
      padding: 0,
    },
    closeButton: {
      justifyContent: "center",
      alignItems: "center",
      padding: 4,
    },
  });
