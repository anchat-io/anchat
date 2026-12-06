import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

// Geometry lifted verbatim from the add-friend / privacy-exceptions picker so
// the three read as the same control. A list of conversations that looks
// subtly different from the other list of conversations is a list the reader
// has to learn twice.
export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    modalContainer: {
      flex: 1,
    },
    // Row rather than a bare TextInput, because the box holds the input AND the
    // clear (×), so the × sits INSIDE the box and the input keeps the vertical
    // padding that sets the height.
    searchBox: {
      paddingHorizontal: 16,
      paddingTop: 8,
      paddingBottom: 12,
    },
    searchInputRow: {
      flexDirection: "row",
      alignItems: "center",
      borderWidth: 1,
      borderRadius: 12,
      paddingHorizontal: 14,
      gap: 8,
    },
    searchInput: {
      flex: 1,
      paddingVertical: 10,
      fontSize: 15,
    },
    listContent: {
      paddingHorizontal: 12,
      paddingBottom: 12,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 12,
      marginBottom: 8,
    },
    rowInfo: {
      flex: 1,
      marginLeft: 12,
    },
    rowName: {
      fontSize: 15,
      fontWeight: "600",
      marginBottom: 2,
      color: theme.colors.text,
    },
    rowSub: {
      fontSize: 13,
      fontWeight: "400",
      color: theme.colors.textSecondary,
    },
    selectedIndicator: {
      marginLeft: 8,
    },
    checkmarkCircle: {
      width: 24,
      height: 24,
      borderRadius: 12,
      backgroundColor: "#00CED1",
      justifyContent: "center",
      alignItems: "center",
    },
    // Pinned below the list in normal flow, never floating over it, so the last
    // row can never sit underneath. AppModal's root already carries the bottom
    // inset, so this adds only its own 12pt.
    footer: {
      paddingHorizontal: 20,
      paddingTop: 12,
      paddingBottom: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    // ALWAYS mounted and disabled while nothing is picked, rather than appearing
    // on first selection — a footer that materialises would resize the list the
    // moment a row is tapped, and the label already reads as an affordance.
    ctaButton: {
      borderRadius: 12,
      paddingVertical: 16,
      alignItems: "center",
      justifyContent: "center",
    },
    ctaButtonDisabled: {
      opacity: 0.4,
    },
    ctaText: {
      fontSize: 16,
      fontWeight: "600",
      color: "#000000",
    },
    modalEmpty: {
      flex: 1,
      justifyContent: "flex-start",
      alignItems: "center",
      paddingHorizontal: 16,
      paddingTop: 40,
    },
    emptyText: {
      fontSize: 15,
      color: theme.colors.textSecondary,
      textAlign: "center",
    },
  });
