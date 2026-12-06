import { StyleSheet } from "react-native";
import { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme, useThemeColors: boolean) =>
  StyleSheet.create({
    container: {
      ...StyleSheet.absoluteFill,
      backgroundColor: useThemeColors ? theme.colors.background : "#000000",
      zIndex: 99999,
      justifyContent: "center",
      alignItems: "center",
    },
    content: {
      alignItems: "center",
      paddingHorizontal: 40,
    },
    spinner: {
      marginBottom: 24,
    },
    text: {
      marginTop: 20,
      fontSize: 18,
      fontWeight: "600",
      color: useThemeColors ? theme.colors.textSecondary : "rgba(255, 255, 255, 0.6)",
      textAlign: "center",
    },
    // Styles for no_internet type
    wifiIcon: {
      marginBottom: 8,
    },
    title: {
      color: "#FFFFFF",
      fontSize: 22,
      fontWeight: "600",
      marginTop: 24,
      marginBottom: 12,
      textAlign: "center",
    },
    subtitle: {
      color: "#888888",
      fontSize: 16,
      textAlign: "center",
      lineHeight: 24,
      marginBottom: 32,
    },
    reconnectingRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
    },
    reconnectingText: {
      color: "#AAAAAA",
      fontSize: 15,
    },
  });
