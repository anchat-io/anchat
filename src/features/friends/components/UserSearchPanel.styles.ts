/**
 * UserSearchPanel Styles (the modal and the Search screen host the same panel)
 * Simple, clean modal for user selection
 */

import { StyleSheet } from "react-native";

export const createStyles = () =>
  StyleSheet.create({
    container: {
      flex: 1,
    },
    // Static search box at the top of the sheet, in layout flow — identical
    // to PublicGroupsModal's search (same wrapper padding, same input styling)
    // so the two sheets look and sit the same.
    searchBox: {
      paddingHorizontal: 16,
      paddingTop: 8,
      paddingBottom: 12,
    },
    // Bordered row wrapping the input + clear (×): the border lives on the row
    // so the × sits INSIDE the box; the input keeps the vertical padding so the
    // box height is unchanged.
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
    // The Search button beside the field: the iPhone keyboard's
    // "search" key is not always where a thumb is, and a lookup costs budget, so
    // asking is a visible act.
    searchButton: {
      paddingHorizontal: 14,
      paddingVertical: 10,
      borderRadius: 12,
      marginLeft: 8,
      justifyContent: "center",
    },
    searchButtonText: {
      fontSize: 15,
      fontWeight: "600",
    },
    searchRow: {
      flexDirection: "row",
      alignItems: "stretch",
    },
    listContent: {
      paddingHorizontal: 12,
      // No bottom padding: the old CTA floated over the list, so 95pt of dead
      // space was reserved to keep the last row clear of it. The CTA now lives in
      // a pinned footer that takes its own space in layout flow.
      paddingBottom: 12,
    },
    userItem: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 12,
      marginBottom: 8,
    },
    userInfo: {
      flex: 1,
      marginLeft: 12,
    },
    displayName: {
      fontSize: 15,
      fontWeight: "600",
      marginBottom: 2,
    },
    username: {
      fontSize: 13,
      fontWeight: "400",
    },
    inlineActionButton: {
      flexDirection: "row",
      alignItems: "center",
      paddingHorizontal: 12,
      paddingVertical: 6,
      backgroundColor: "rgba(0, 206, 209, 0.15)",
      borderRadius: 16,
      gap: 4,
      borderWidth: 1,
      borderColor: "rgba(0, 206, 209, 0.4)",
    },
    inlineButtonText: {
      color: "#00CED1",
      fontSize: 13,
      fontWeight: "600",
    },
    loadingContainer: {
      // Sit at the SAME vertical position as the "No users available" empty
      // state. That empty view renders INSIDE the FlatList content (listContent
      // has no top padding now that the search box is in layout flow) + its own
      // emptyContainer paddingTop 100. The spinner replaces the whole list, so
      // it needs the same 100 to line up — no jump between loading and empty.
      flex: 1,
      justifyContent: "flex-start",
      alignItems: "center",
      paddingHorizontal: 16,
      paddingTop: 100,
    },
    loadingText: {
      marginTop: 12,
      fontSize: 14,
    },
    emptyContainer: {
      flex: 1,
      justifyContent: "flex-start",
      alignItems: "center",
      paddingHorizontal: 16,
      paddingTop: 100,
    },
    emptyText: {
      fontSize: 16,
      marginTop: 16,
      textAlign: "center",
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
    // Pinned CTA footer — copied verbatim from the Create Group modal so the
    // primary action sits in the same place with the same look.
    // The theme-dependent colors (footer background / border, button background)
    // are applied inline at the call site, matching this file's convention of a
    // theme-less createStyles.
    footer: {
      paddingHorizontal: 20,
      paddingTop: 12,
      paddingBottom: 12,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    createButton: {
      borderRadius: 12,
      paddingVertical: 16,
      alignItems: "center",
      justifyContent: "center",
    },
    createButtonDisabled: {
      opacity: 0.5,
    },
    createButtonText: {
      fontSize: 16,
      fontWeight: "600",
      color: "#000000",
    },
  });
