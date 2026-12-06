import { StyleSheet, Platform } from "react-native";
import type { EdgeInsets } from "react-native-safe-area-context";

export const viewerColors = {
  white: "#FFFFFF",
  black: "#000000",
  chrome: "rgba(0, 0, 0, 0.7)",
  scrim: "rgba(0, 0, 0, 0.5)",
};

export const createViewerStyles = (insets?: EdgeInsets) =>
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
    header: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      zIndex: 10,
      flexDirection: "row",
      justifyContent: "flex-end",
      alignItems: "center",
      backgroundColor: viewerColors.chrome,
      // Android needs extra padding since SafeAreaView doesn't work well in Modals
      paddingTop: Platform.OS === "android" ? (insets?.top ?? 0) + 16 : (insets?.top ?? 0),
    },
    footer: {
      position: "absolute",
      bottom: 0,
      left: 0,
      right: 0,
      zIndex: 999,
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      backgroundColor: viewerColors.chrome,
      paddingBottom: Platform.OS === "android" ? (insets?.bottom ?? 0) + 24 : (insets?.bottom ?? 0),
    },
    closeButton: {
      flexDirection: "row",
      paddingVertical: 8,
      paddingHorizontal: 12,
      justifyContent: "center",
      alignItems: "center",
      gap: 6,
    },
    closeButtonText: {
      color: viewerColors.white,
      fontSize: 15,
      fontWeight: "600",
    },
    footerActionButton: {
      flexDirection: "row",
      paddingVertical: 12,
      paddingHorizontal: 16,
      justifyContent: "center",
      alignItems: "center",
      gap: 6,
    },
    footerActionText: {
      color: viewerColors.white,
      fontSize: 15,
      fontWeight: "600",
    },
    footerSpacer: {
      width: 40,
    },
    counter: {
      color: viewerColors.white,
      fontSize: 15,
      fontWeight: "600",
      paddingHorizontal: 16,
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
