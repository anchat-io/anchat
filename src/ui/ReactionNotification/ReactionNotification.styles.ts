import React from "react";
import { StyleSheet } from "react-native";
import { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      position: "absolute",
      // `bottom` comes from the caller via `style`. Only ChatScreen measures
      // the composer, and the composer's height is what this has to clear.
      bottom: 0,
      right: 12,
      width: 48,
      height: 48,
      zIndex: 30,
    },
    buttonContainer: {
      width: 48,
      height: 48,
      borderRadius: 24,
      justifyContent: "center",
      alignItems: "center",
      ...theme.effects.shadow.medium,
    },
    glassButton: {
      width: 48,
      height: 48,
      borderRadius: 24,
      overflow: "hidden",
    },
    buttonContent: {
      width: "100%",
      height: "100%",
      justifyContent: "center",
      alignItems: "center",
    },
    badge: {
      position: "absolute",
      top: -4,
      right: -4,
      backgroundColor: "rgba(0, 0, 0, 0.6)",
      borderRadius: 10,
      minWidth: 18,
      height: 18,
      justifyContent: "center",
      alignItems: "center",
      paddingHorizontal: 4,
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
      zIndex: 40,
    },
    badgeText: {
      color: theme.colors.primary,
      fontSize: 10,
      fontWeight: "bold",
    },
    blurInner: {
      backgroundColor: "rgba(255, 255, 255, 0.08)",
      width: "100%",
      height: "100%",
      justifyContent: "center",
      alignItems: "center",
    },
  });
