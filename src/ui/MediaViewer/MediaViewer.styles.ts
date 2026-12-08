import { StyleSheet } from "react-native";

export const viewerColors = {
  white: "#FFFFFF",
  black: "#000000",
  chrome: "rgba(0, 0, 0, 0.7)",
  scrim: "rgba(0, 0, 0, 0.5)",
};

export const createViewerStyles = () =>
  StyleSheet.create({
    container: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: viewerColors.black,
      overflow: "hidden" as const,
    },
    fullImage: {
      width: "100%",
      height: "100%",
      flex: 1,
    },
    pagePlaceholder: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
    },
    /** A line of text on a page (a locked video says why it waits). */
    pageNote: {
      color: viewerColors.white,
      fontSize: 15,
      fontWeight: "600",
    },
    savedIndicatorOverlay: {
      ...StyleSheet.absoluteFill,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: viewerColors.scrim,
      zIndex: 100,
    },
    savedIndicatorContent: {
      alignItems: "center",
      justifyContent: "center",
      padding: 24,
      borderRadius: 16,
      backgroundColor: viewerColors.chrome,
    },
    savedIndicatorText: {
      color: viewerColors.white,
      fontSize: 18,
      fontWeight: "600",
      marginTop: 8,
    },
  });
