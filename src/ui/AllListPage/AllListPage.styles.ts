/**
 * AllListPage styles: the search field as the Add friend search draws it.
 */

import { StyleSheet } from "react-native";

/** The height of the search field and of the add button beside it. */
const SEARCH_HEIGHT = 44;

export const styles = StyleSheet.create({
  page: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    // Above the group screen's own floating bar (zIndex 100).
    zIndex: 200,
  },
  content: { paddingHorizontal: 16 },
  // The list fills what is left below the fixed search row.
  list: { flex: 1 },
  // The search field and the add button share one height: the row stretches
  // both to it, and the button is as wide as it is tall.
  searchRow: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: 8,
    paddingBottom: 12,
  },
  searchInputRow: {
    flex: 1,
    height: SEARCH_HEIGHT,
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    gap: 8,
  },
  searchInput: {
    flex: 1,
    paddingVertical: 0,
    fontSize: 15,
  },
  addButton: {
    width: SEARCH_HEIGHT,
    height: SEARCH_HEIGHT,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  empty: {
    fontSize: 14,
    textAlign: "center",
    paddingVertical: 24,
  },
});
