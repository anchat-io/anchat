import { StyleSheet } from "react-native";

export const styles = StyleSheet.create({
  // IN FLOW, not absolute — the same decision as for the composer.
  //
  // Selection mode REPLACES the composer (`{!isSelectionMode && …}` in
  // ChatScreen), and the message list is `flex: 1` against whatever sibling sits
  // below it. While this bar was absolutely positioned it took no flow space at
  // all, so the list grew into the room the composer had been holding and this
  // bar was painted on top of it. The last message ended up underneath: not
  // tappable, because the bar swallows the touch, and impossible to scroll clear
  // of, because the list's bottom gap is 40px of breathing room that assumes the
  // space below is already occupied.
  //
  // In flow, the list's box ends where this bar begins and that gap is correct
  // again — with nothing measuring anything, which is the point. The bar pays
  // its own safe-area inset, exactly as the composer does.
  container: {
    paddingHorizontal: 16,
    paddingTop: 8,
  },
  glassContainer: {
    borderRadius: 20,
    overflow: "hidden",
  },
  blurContainer: {
    borderRadius: 20,
    overflow: "hidden",
    backgroundColor: "rgba(30, 30, 30, 0.8)",
  },
  contentContainer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 12,
    paddingHorizontal: 16,
  },
  cancelButton: {
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  cancelText: {
    fontSize: 16,
    fontWeight: "500",
  },
  countContainer: {
    flex: 1,
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "center",
    gap: 8,
  },
  countText: {
    fontSize: 16,
    fontWeight: "600",
  },
  selectAllButton: {
    paddingVertical: 4,
    paddingHorizontal: 8,
  },
  selectAllText: {
    fontSize: 16,
    fontWeight: "600",
  },
  deleteButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 8,
    paddingHorizontal: 12,
    backgroundColor: "rgba(255, 59, 48, 0.15)",
    borderRadius: 12,
  },
  deleteButtonDisabled: {
    opacity: 0.5,
  },
  deleteText: {
    fontSize: 16,
    fontWeight: "600",
    color: "#FF3B30",
  },
});
