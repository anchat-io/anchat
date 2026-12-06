import { StyleSheet } from "react-native";
import type { Theme } from "@/ui/theme";

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: theme.colors.background,
    },
    content: {
      paddingHorizontal: 16,
      paddingBottom: 100,
    },
    // Sits above the list rather than under the title: what a user needs before
    // deciding is what an exception discloses, and reading it after switching
    // one on is too late.
    blurb: {
      fontSize: 13,
      lineHeight: 19,
      color: theme.colors.textSecondary,
      marginBottom: 20,
    },
    // Sits above the list, not in the header: adding is the act that costs
    // something, so it should read as a decision rather than a chrome affordance.
    addButton: {
      flexDirection: "row",
      alignItems: "center",
      gap: 8,
      paddingVertical: 12,
      marginBottom: 4,
    },
    addLabel: {
      fontSize: 16,
      fontWeight: "600",
    },
    // Destructive red is deliberately NOT used. Removing an exception restores
    // protection — it is the safe direction, and colouring it as danger would
    // discourage the thing we want to be easy.
    removeLabel: {
      fontSize: 15,
      fontWeight: "500",
      color: theme.colors.primary,
    },
    emptyInline: {
      alignItems: "center",
      paddingVertical: 40,
      gap: 12,
    },
    // Same search box as the add-friend picker: bordered row wrapping the input
    // and the clear (×), so the × sits INSIDE the box and the input keeps the
    // vertical padding that sets the height.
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
    // Row geometry lifted from the add-friend picker so the two read as the same
    // control. Same paddings, same radius, same 12pt gutter to the text block —
    // a list of people that looks subtly different from the other list of people
    // is a list the reader has to learn twice.
    modalContainer: {
      flex: 1,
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
      paddingTop: 100,
    },
    emptyContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      paddingVertical: 60,
    },
    emptyText: {
      fontSize: 18,
      fontWeight: "600",
      color: theme.colors.textSecondary,
      marginTop: 16,
      textAlign: "center",
    },
    loadingText: {
      fontSize: 15,
      color: theme.colors.textSecondary,
    },
  });
