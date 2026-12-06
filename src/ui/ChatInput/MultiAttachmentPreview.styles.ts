import { StyleSheet } from "react-native";

// Color constants for overlay styles
export const overlayColors = {
  badgeBackground: "rgba(0, 0, 0, 0.6)",
  white: "#FFFFFF",
};

export const styles = StyleSheet.create({
  // A row of the composer's column, above the input row (ChatInput): it takes
  // its own height, so nothing is drawn over it or under it.
  container: {
    paddingHorizontal: 16,
    marginBottom: 6,
  },
  scrollContent: {
    flexDirection: "row",
    gap: 8,
    paddingVertical: 4,
  },
  attachmentWrapper: {
    borderRadius: 12,
    overflow: "hidden",
    position: "relative",
  },
  attachmentImage: {
    borderRadius: 12,
  },
  deleteButton: {
    position: "absolute",
    top: 4,
    right: 4,
    width: 20,
    height: 20,
    borderRadius: 10,
    justifyContent: "center",
    alignItems: "center",
  },
  countBadge: {
    position: "absolute",
    bottom: 4,
    right: 4,
    borderRadius: 10,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  countText: {
    fontSize: 11,
    fontWeight: "600",
  },
  sendingOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.5)",
    borderRadius: 12,
    justifyContent: "center",
    alignItems: "center",
    gap: 4,
  },
  sendingText: {
    color: "#FFFFFF",
    fontSize: 11,
    fontWeight: "600",
  },
  cancelButton: {
    position: "absolute",
    top: 4,
    right: 4,
    padding: 2,
  },
  videoOverlay: {
    ...StyleSheet.absoluteFill,
    justifyContent: "center",
    alignItems: "center",
  },
  playIconContainer: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: "rgba(0, 0, 0, 0.5)",
    justifyContent: "center",
    alignItems: "center",
  },
  durationText: {
    position: "absolute",
    bottom: 4,
    left: 4,
    color: "#FFFFFF",
    fontSize: 10,
    fontWeight: "600",
    backgroundColor: "rgba(0, 0, 0, 0.6)",
    paddingHorizontal: 4,
    paddingVertical: 2,
    borderRadius: 4,
  },
});
