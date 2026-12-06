import { StyleSheet } from "react-native";

export const styles = StyleSheet.create({
  // A plain press dim: no animated layer inside the GlassView, which does not
  // composite there on iOS liquid glass.
  pressed: {
    opacity: 0.7,
  },
  primaryRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 8,
  },
  reactionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  emojiButton: {
    width: 40,
    height: 40,
    justifyContent: "center",
    alignItems: "center",
    borderRadius: 20,
  },
  emoji: {
    fontSize: 28,
  },
  expandButton: {
    width: 40,
    height: 40,
    justifyContent: "center",
    alignItems: "center",
    borderRadius: 20,
    backgroundColor: "rgba(255, 255, 255, 0.08)",
    marginHorizontal: 8,
  },
  expandedHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 8,
    marginBottom: 8,
  },
  searchContainer: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(255, 255, 255, 0.1)",
    borderRadius: 12,
    paddingHorizontal: 10,
    height: 36,
    marginRight: 8,
  },
  searchInput: {
    flex: 1,
    marginLeft: 8,
    fontSize: 14,
    color: "#fff",
    height: 36,
  },
  expandedScrollView: {
    maxHeight: 162, // 3 rows × 54px each
  },
  noResultsText: {
    color: "rgba(255, 255, 255, 0.5)",
    fontSize: 14,
    textAlign: "center",
    paddingVertical: 20,
  },
  collapseButton: {
    width: 40,
    height: 32,
    justifyContent: "center",
    alignItems: "center",
    borderRadius: 16,
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  expandedContainer: {
    // No horizontal padding - emojis use full width
  },
  categoryHeader: {
    color: "rgba(255, 255, 255, 0.5)",
    fontSize: 12,
    fontWeight: "600",
    marginTop: 10,
    marginBottom: 6,
    paddingHorizontal: 4,
  },
  expandedRow: {
    flexDirection: "row",
    justifyContent: "space-around",
    marginBottom: 6,
  },
  emojiButtonExpanded: {
    width: 48,
    height: 48,
    justifyContent: "center",
    alignItems: "center",
    borderRadius: 24,
  },
  emojiExpanded: {
    fontSize: 28,
  },
});
