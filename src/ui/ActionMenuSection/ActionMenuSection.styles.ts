import { StyleSheet, ViewStyle } from "react-native";
import { Spacing } from "@/config/spacing";

export const styles = StyleSheet.create({
  container: {
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 12,
    elevation: 8,
    overflow: "hidden",
  },
  containerSmall: {
    borderRadius: 16,
    paddingHorizontal: 12,
    paddingVertical: 6,
    alignSelf: "flex-end",
    minWidth: 100,
    marginTop: 8,
  },
  containerTextMessage: {
    borderRadius: 20,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignSelf: "flex-end",
    marginTop: 4,
  },
  containerDefault: {
    borderRadius: 24,
    paddingHorizontal: Spacing.horizontal,
    paddingVertical: 10,
    alignSelf: "auto",
    marginTop: 0,
  },
  blurViewDark: {
    backgroundColor: "rgba(45, 45, 45, 0.95)",
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.1)",
  },
  actionIconRow: {
    flexDirection: "column",
    justifyContent: "center",
    alignItems: "stretch",
    paddingVertical: 4,
    gap: 4,
  },
  actionIconButton: {
    flexDirection: "row",
    justifyContent: "flex-start",
    alignItems: "center",
    gap: 12,
    paddingVertical: 12,
    paddingHorizontal: Spacing.horizontal,
  },
  actionIconLabel: {
    fontSize: 15,
    fontWeight: "500",
  },
  actionDivider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 16,
    backgroundColor: "rgba(255, 255, 255, 0.1)",
  },
  actionDividerSmall: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: "rgba(255, 255, 255, 0.1)",
    width: "90%",
    alignSelf: "center",
    marginVertical: 2,
  },
  // Horizontal layout for text messages
  actionHorizontalRow: {
    flexDirection: "column",
    justifyContent: "center",
    alignItems: "stretch",
    paddingVertical: 2,
    gap: 2,
  },
  actionHorizontalButton: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 16,
    paddingVertical: 8,
    paddingHorizontal: 14,
  },
  actionHorizontalLabel: {
    fontSize: 15,
    fontWeight: "600",
  },
  actionHorizontalDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: "rgba(255, 255, 255, 0.15)",
    marginHorizontal: 8,
  },
  // Styles for small/attachment buttons
  actionIconButtonSmall: {
    paddingVertical: 8,
    paddingHorizontal: 8,
    justifyContent: "space-between",
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
});
