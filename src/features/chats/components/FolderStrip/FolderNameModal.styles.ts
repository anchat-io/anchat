import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (_theme: Theme) =>
  StyleSheet.create({
    body: {
      paddingHorizontal: 20,
      paddingTop: 16,
      gap: 16,
    },
    input: {
      borderWidth: 1,
      borderRadius: 12,
      paddingHorizontal: 14,
      paddingVertical: 12,
      fontSize: 16,
    },
    cta: {
      borderRadius: 12,
      paddingVertical: 16,
      alignItems: "center",
      justifyContent: "center",
    },
    ctaDisabled: {
      opacity: 0.4,
    },
    ctaText: {
      fontSize: 16,
      fontWeight: "600",
      color: "#000000",
    },
  });
