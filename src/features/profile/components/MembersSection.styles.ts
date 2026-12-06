/**
 * MembersSection Styles
 */

import { StyleSheet } from "react-native";

export const styles = StyleSheet.create({
  seeAll: {
    alignSelf: "center",
    paddingVertical: 10,
    paddingHorizontal: 16,
  },
  seeAllText: {
    fontSize: 14,
    fontWeight: "600",
  },
  container: {
    marginBottom: 16,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 12,
  },
  title: {
    fontSize: 13,
    fontWeight: "600",
    letterSpacing: 0.5,
  },
  addButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
    borderWidth: 1,
  },
  addButtonText: {
    fontSize: 13,
    fontWeight: "500",
  },
  // Explains why the count can exceed the rows. States the rule, not
  // this group's numbers — it must never disclose HOW MANY are hidden.
  listingNote: {
    fontSize: 12,
    lineHeight: 16,
    marginBottom: 12,
  },
});
