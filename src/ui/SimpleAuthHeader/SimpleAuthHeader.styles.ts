/**
 * SimpleAuthHeader Styles
 * Positioned absolute at top of screen
 */

import type { Theme } from "@/ui/theme";
import { StyleSheet } from "react-native";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    header: {
      position: "absolute",
      top: 60,
      left: 0,
      right: 0,
      height: 60,
      zIndex: 100,
      justifyContent: "center",
    },
    headerContent: {
      display: "flex",
      alignItems: "center",
      paddingHorizontal: 12,
      justifyContent: "space-between",
    },
    backButton: {
      position: "absolute",
      left: 12,
      width: 44,
      height: 44,
      justifyContent: "center",
      alignItems: "center",
      borderRadius: 22,
    },
    spacer: {
      width: 44,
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
    backButtonContent: {
      padding: 8,
      justifyContent: "center",
      alignItems: "center",
    },
    title: {
      fontSize: 18,
      fontWeight: "600",
      textAlign: "center",
      color: theme.colors.text,
    },
  });
