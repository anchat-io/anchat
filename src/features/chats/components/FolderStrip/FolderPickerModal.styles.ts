import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (_theme: Theme) =>
  StyleSheet.create({
    // Fills the sheet. It was capped at 360, which fit six rows and made a
    // seventh folder look like it did not exist — the list scrolled, but with
    // nothing below the cap to show that it could.
    body: {
      flex: 1,
    },
    bodyContent: {
      paddingHorizontal: 20,
      paddingTop: 12,
      paddingBottom: 20,
      gap: 8,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 12,
      borderWidth: 1,
      borderRadius: 12,
      paddingHorizontal: 14,
      paddingVertical: 14,
    },
    rowText: {
      flex: 1,
      fontSize: 16,
    },
  });
