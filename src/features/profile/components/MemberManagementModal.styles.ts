/**
 * MemberManagementModal Styles
 */

import { StyleSheet } from "react-native";

export const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.6)",
    justifyContent: "center",
    alignItems: "center",
    padding: 20,
  },
  container: {
    width: "100%",
    maxWidth: 340,
    borderRadius: 16,
    overflow: "hidden",
  },
  header: {
    padding: 20,
    borderBottomWidth: 1,
    alignItems: "center",
  },
  displayName: {
    fontSize: 18,
    fontWeight: "600",
    marginTop: 12,
  },
  username: {
    fontSize: 14,
    marginTop: 4,
  },
  role: {
    fontSize: 13,
    marginTop: 6,
  },
  actions: {
    padding: 8,
    gap: 8,
  },
  promoteButton: {
    backgroundColor: "rgba(52, 199, 89, 0.1)",
    padding: 16,
    borderRadius: 12,
    alignItems: "center",
  },
  promoteButtonText: {
    color: "#34C759",
    fontSize: 16,
    fontWeight: "500",
  },
  adminTierHint: {
    fontSize: 12,
    textAlign: "center",
    paddingHorizontal: 12,
    marginTop: -2,
  },
  demoteButton: {
    backgroundColor: "rgba(255, 149, 0, 0.1)",
    padding: 16,
    borderRadius: 12,
    alignItems: "center",
  },
  demoteButtonText: {
    color: "#FF9500",
    fontSize: 16,
    fontWeight: "500",
  },
  removeButton: {
    backgroundColor: "rgba(255, 59, 48, 0.1)",
    padding: 16,
    borderRadius: 12,
    alignItems: "center",
  },
  removeButtonText: {
    color: "#FF3B30",
    fontSize: 16,
    fontWeight: "500",
  },
  cancelContainer: {
    padding: 8,
    paddingTop: 0,
  },
  cancelButton: {
    padding: 16,
    borderRadius: 12,
    alignItems: "center",
    backgroundColor: "rgba(128, 128, 128, 0.1)",
  },
  cancelButtonText: {
    fontSize: 16,
    fontWeight: "500",
  },
  loadingOverlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0, 0, 0, 0.3)",
    justifyContent: "center",
    alignItems: "center",
    borderRadius: 16,
  },
});
