import { StyleSheet, Dimensions, Platform } from "react-native";
import { Theme } from "@/ui/theme";

// Color constants for overlay and background styles
const overlayColors = {
  statusOverlay: "rgba(0, 0, 0, 0.4)",
  loadingOverlay: "rgba(0,0,0,0.3)",
  uploadOverlay: "rgba(0,0,0,0.5)",
  downloadButton: "rgba(0,0,0,0.5)",
  errorContainer: "rgba(0,0,0,0.05)",
  retryButton: "rgba(0,0,0,0.1)",
  imageViewer: "#000000",
  videoThumbnail: "#1a1a1a",
  videoPlayButton: "rgba(0, 0, 0, 0.6)",
  videoDurationBadge: "rgba(0, 0, 0, 0.6)",
  videoPlayer: "#000000",
  white: "#FFFFFF",
  transparent: "transparent",
};

const backgroundColors = {
  userBubble: "#0081FF",
  otherBubble: "rgba(230, 230, 230, 0.95)",
  fileIcon: "rgba(255,255,255,0.2)",
};

const { width: SCREEN_WIDTH } = Dimensions.get("window");
export const MAX_IMAGE_WIDTH = SCREEN_WIDTH * 0.7;

export const createStyles = (theme: Theme, insets?: { top: number; bottom: number }) =>
  StyleSheet.create({
    container: {
      marginBottom: 4,
      maxWidth: "100%",
    },
    bubbleContainer: {
      borderRadius: 20,
      overflow: "hidden",
      position: "relative",
    },
    imageContainer: {
      position: "relative",
      overflow: "hidden",
      minHeight: 200,
      maxHeight: 400,
      width: "100%",
      display: "flex",
      justifyContent: "center",
      alignItems: "center",
    },
    imageWrapper: {
      position: "relative",
      borderRadius: 18,
      overflow: "hidden",
    },
    image: {
      width: "100%",
      minHeight: 200,
      maxHeight: 400,
      borderRadius: 18,
    },
    // The message clock stays readable over a file that is uploading.
    statusAboveUpload: {
      zIndex: 11,
    },
    statusOverlay: {
      position: "absolute",
      bottom: 8,
      right: 8,
      borderRadius: 12,
      paddingHorizontal: 8,
      paddingVertical: 4,
      flexDirection: "row",
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: overlayColors.statusOverlay,
    },
    loadingContainer: {
      justifyContent: "center",
      alignItems: "center",
      position: "relative",
      overflow: "hidden",
    },
    shimmerBackground: {
      ...StyleSheet.absoluteFill,
    },
    shimmerPulse: {
      ...StyleSheet.absoluteFill,
    },
    loadingContent: {
      justifyContent: "center",
      alignItems: "center",
      zIndex: 10,
      gap: 8,
    },
    loadingText: {
      fontSize: 12,
      fontWeight: "500",
    },
    loadingOverlay: {
      ...StyleSheet.absoluteFill,
      justifyContent: "center",
      alignItems: "center",
      zIndex: 10,
    },
    uploadOverlay: {
      ...StyleSheet.absoluteFill,
      justifyContent: "center",
      alignItems: "center",
      zIndex: 10,
      backgroundColor: overlayColors.uploadOverlay,
    },
    errorOverlay: {
      position: "absolute",
      bottom: 8,
      right: 8,
      width: 28,
      height: 28,
      borderRadius: 14,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: "rgba(255, 59, 48, 0.9)",
    },
    uploadProgressContainer: {
      alignItems: "center",
      justifyContent: "center",
    },
    uploadText: {
      fontSize: 12,
      fontWeight: "600",
      marginTop: 8,
    },
    fileContainer: {
      flexDirection: "row",
      alignItems: "center",
      padding: 12,
      gap: 12,
    },
    fileIconContainer: {
      width: 40,
      height: 40,
      borderRadius: 20,
      justifyContent: "center",
      alignItems: "center",
    },
    fileInfo: {
      flex: 1,
      justifyContent: "center",
    },
    fileName: {
      fontSize: 14,
      fontWeight: "600",
      marginBottom: 2,
    },
    fileSize: {
      fontSize: 12,
      opacity: 0.8,
    },
    footer: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      paddingHorizontal: 12,
      paddingBottom: 8,
      paddingTop: 4,
    },
    timeText: {
      fontSize: 10,
      fontWeight: "500",
      opacity: 0.8,
    },
    statusContainer: {
      flexDirection: "row",
      alignItems: "center",
    },
    downloadButton: {
      position: "absolute",
      bottom: 12,
      right: 12,
      width: 36,
      height: 36,
      borderRadius: 18,
      justifyContent: "center",
      alignItems: "center",
      zIndex: 20,
    },
    errorContainer: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      justifyContent: "center",
      alignItems: "center",
    },
    errorText: {
      marginTop: 8,
      fontSize: 12,
      fontWeight: "500",
    },
    retryButton: {
      marginTop: 8,
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 12,
      backgroundColor: overlayColors.retryButton,
    },
    retryText: {
      fontSize: 12,
      fontWeight: "600",
    },
    bubble: {
      borderRadius: 18,
      overflow: "hidden",
      maxWidth: MAX_IMAGE_WIDTH,
      minWidth: 200,
    },
    userBubble: {
      // Background color applied dynamically or via theme
    },
    otherBubble: {
      // Background color applied dynamically or via theme
    },
    fullImage: {
      width: "100%",
      height: "100%",
    },
    imageViewerContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: "#000000",
      overflow: "hidden" as const,
    },
    imageViewerContent: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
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
      color: "#FFFFFF",
      fontSize: 15,
      fontWeight: "600",
    },
    viewerHeader: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      zIndex: 10,
      flexDirection: "row",
      justifyContent: "flex-end",
      alignItems: "center",
      backgroundColor: "rgba(0, 0, 0, 0.7)",
      // Android needs extra padding since SafeAreaView doesn't work well in Modals
      paddingTop: Platform.OS === "android" ? (insets?.top ?? 0) + 16 : (insets?.top ?? 0),
    },
    viewerFooter: {
      position: "absolute",
      bottom: 0,
      left: 0,
      right: 0,
      zIndex: 999,
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      backgroundColor: "rgba(0, 0, 0, 0.7)",
      // Android needs extra padding since SafeAreaView doesn't work well in Modals
      paddingBottom: Platform.OS === "android" ? (insets?.bottom ?? 0) + 24 : (insets?.bottom ?? 0),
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
      color: "#FFFFFF",
      fontSize: 15,
      fontWeight: "600",
    },
    headerActions: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
    },
    actionIconButtonSmall: {
      width: 40,
      height: 40,
      borderRadius: 20,
      backgroundColor: "rgba(0, 0, 0, 0.5)",
      justifyContent: "center",
      alignItems: "center",
    },
    uploadOverlayContent: {
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      gap: 8,
    },
    fullImageViewer: {
      width: "100%",
      height: "100%",
      flex: 1,
    },
    // Video-specific styles
    videoThumbnailPlaceholder: {
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: overlayColors.videoThumbnail,
    },
    videoPlayButton: {
      position: "absolute",
      top: "50%",
      left: "50%",
      marginTop: -30, // Half of height
      marginLeft: -30, // Half of width
      width: 60,
      height: 60,
      borderRadius: 30,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: overlayColors.videoPlayButton,
    },
    videoDurationBadge: {
      position: "absolute",
      bottom: 8,
      left: 8,
      borderRadius: 4,
      paddingHorizontal: 6,
      paddingVertical: 2,
      backgroundColor: overlayColors.videoDurationBadge,
    },
    videoDurationText: {
      fontSize: 12,
      fontWeight: "600",
      color: overlayColors.white,
    },
    videoSizeBadge: {
      position: "absolute",
      bottom: 8,
      right: 8,
      borderRadius: 4,
      paddingHorizontal: 6,
      paddingVertical: 2,
      backgroundColor: overlayColors.videoDurationBadge,
    },
    downloadProgressText: {
      fontSize: 10,
      fontWeight: "600",
      color: overlayColors.white,
      marginTop: 4,
    },
    videoPlayerContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: "#000000",
    },
    videoPlayer: {
      width: "100%",
      height: "80%",
    },
    gestureRoot: {
      flex: 1,
    },
    galleryContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
    },
    footerSpacer: {
      width: 40,
    },
    // Centered "Done" indicator overlay
    savedIndicatorOverlay: {
      ...StyleSheet.absoluteFill,
      justifyContent: "center",
      alignItems: "center",
      backgroundColor: "rgba(0, 0, 0, 0.5)",
      zIndex: 100,
    },
    savedIndicatorContent: {
      alignItems: "center",
      justifyContent: "center",
      padding: 24,
      borderRadius: 16,
      backgroundColor: "rgba(0, 0, 0, 0.7)",
    },
    savedIndicatorText: {
      color: "#FFFFFF",
      fontSize: 18,
      fontWeight: "600",
      marginTop: 8,
    },
  });

// Export color constants for use in component
export { overlayColors, backgroundColors };
