import { StyleSheet } from "react-native";
import { Spacing } from "@/config/spacing";

export const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "flex-start",
    alignItems: "center",
    paddingTop: 300,
  },
  menuContainer: {
    width: 320,
  },
  messagePreviewWrapper: {
    marginTop: 6,
    marginBottom: 8,
    maxWidth: 320,
  },
  messagePreview: {
    borderRadius: 20,
    paddingHorizontal: Spacing.horizontal,
    paddingVertical: 12,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 8,
    elevation: 4,
    overflow: "hidden",
  },
  userMessagePreview: {
    alignSelf: "flex-end",
  },
  otherMessagePreview: {
    alignSelf: "flex-start",
  },
  messagePreviewText: {
    fontSize: 16,
    lineHeight: 20,
  },
  imagePreview: {
    padding: 0,
    paddingHorizontal: 0,
    paddingVertical: 0,
  },
  previewImage: {
    width: 200,
    height: 150,
    borderRadius: 20,
  },
  voiceMemoPreview: {
    flexDirection: "row",
    alignItems: "center",
  },
  reactionPicker: {
    borderRadius: 24,
    paddingHorizontal: Spacing.horizontal,
    paddingVertical: 10,
    marginBottom: 8,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 12,
    elevation: 8,
  },
  actionMenu: {
    // Styles for ActionMenuSection wrapper positioning
    marginTop: 6,
  },
});
