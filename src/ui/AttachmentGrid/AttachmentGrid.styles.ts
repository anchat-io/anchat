import { StyleSheet, Dimensions } from "react-native";
import { Theme } from "@/ui/theme";

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get("window");
export const GRID_MAX_WIDTH = SCREEN_WIDTH * 0.7;

export const createStyles = (theme: Theme) =>
  StyleSheet.create({
    container: {
      borderRadius: 16,
      overflow: "hidden",
    },
    // Overlaid on the bottom-right corner of the collage, exactly as
    // AttachmentBubble overlays it on a single image. Rendered as a plain
    // sibling it fell BELOW the grid in normal flow, which is why the time and
    // ticks appeared on their own line under the photos.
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
      backgroundColor: "rgba(0, 0, 0, 0.4)",
      zIndex: 2,
    },
    // A caption sits directly below, so the collage keeps only its TOP corners
    // rounded and the caption block rounds the bottom — one bubble, two halves. Same treatment AttachmentBubble gives a captioned image.
    captionJoined: {
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
    },
    userContainer: {
      alignSelf: "flex-end",
    },
    otherContainer: {
      alignSelf: "flex-start",
    },
    grid: {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 4,
      maxWidth: GRID_MAX_WIDTH,
    },
    gridThreeItems: {
      // First item takes full width
    },
    gridFiveItems: {
      // First 2 items on top row, 3 on bottom
    },
    gridItem: {
      borderRadius: 8,
      overflow: "hidden",
    },
    gridImage: {
      width: "100%",
      height: "100%",
    },
    loadingContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
    },
    loadingContainerDark: {
      backgroundColor: "#1a1a1a",
    },
    loadingContainerLight: {
      backgroundColor: "#f0f0f0",
    },
    placeholderContainer: {
      flex: 1,
      justifyContent: "center",
      alignItems: "center",
    },
    placeholderContainerDark: {
      backgroundColor: "#1a1a1a",
    },
    placeholderContainerLight: {
      backgroundColor: "#f0f0f0",
    },
    gestureRoot: {
      flex: 1,
    },
    transparentBackground: {
      backgroundColor: "transparent",
    },
    videoOverlay: {
      ...StyleSheet.absoluteFill,
      backgroundColor: "rgba(0, 0, 0, 0.3)",
      justifyContent: "center",
      alignItems: "center",
    },
    videoDuration: {
      color: "#FFFFFF",
      fontSize: 12,
      fontWeight: "600",
      marginTop: 4,
    },
    viewerContainer: {
      flex: 1,
      backgroundColor: "#000000",
      justifyContent: "center",
      alignItems: "center",
    },
    viewerImage: {
      width: "100%",
      height: "80%",
    },
    closeButton: {
      position: "absolute",
      top: 60,
      right: 16,
      zIndex: 10,
      width: 36,
      height: 36,
      borderRadius: 18,
      backgroundColor: "rgba(0, 0, 0, 0.5)",
      justifyContent: "center",
      alignItems: "center",
    },
    imageCounter: {
      position: "absolute",
      top: 70,
      left: 0,
      right: 0,
      alignItems: "center",
      zIndex: 10,
    },
    imageCounterText: {
      color: "#FFFFFF",
      fontSize: 16,
      fontWeight: "600",
    },
    navButton: {
      position: "absolute",
      top: "50%",
      marginTop: -20,
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: "rgba(255,255,255,0.2)",
      justifyContent: "center",
      alignItems: "center",
      zIndex: 10,
    },
    navButtonLeft: {
      left: 16,
    },
    navButtonRight: {
      right: 16,
    },
    galleryContainer: {
      flex: 1,
      width: "100%",
    },
    galleryImageContainer: {
      width: SCREEN_WIDTH,
      justifyContent: "center",
      alignItems: "center",
    },
  });
