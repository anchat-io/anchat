import { StyleSheet } from "react-native";

export const styles = StyleSheet.create({
  imagePreviewContainer: {
    position: "absolute",
    bottom: "100%",
    left: 22,
    marginBottom: 22,
    zIndex: 10,
  },
  imagePreviewWrapper: {
    position: "relative",
  },
  imagePreviewGlass: {
    borderRadius: 20,
    overflow: "hidden",
    padding: 6,
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.1)",
  },
  previewImage: {
    width: 120,
    height: 120,
    borderRadius: 14,
  },
  deleteImageButton: {
    position: "absolute",
    top: -10,
    right: -10,
    width: 28,
    height: 28,
    borderRadius: 14,
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 3,
    borderColor: "#000000",
    zIndex: 11,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.5,
    shadowRadius: 4,
    elevation: 8,
  },
});
