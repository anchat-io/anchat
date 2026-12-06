import { StyleSheet } from "react-native";

export const styles = StyleSheet.create({
  wrapper: {
    marginBottom: 4,
  },
  container: {
    flexDirection: "row",
    alignItems: "center",
    padding: 8,
    paddingRight: 12,
    borderRadius: 20,
    backgroundColor: "", // Match MessageBubble user color
    minWidth: 260,
    height: 48,
  },
  playButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: "rgba(255, 255, 255, 0.25)",
    justifyContent: "center",
    alignItems: "center",
    marginRight: 6,
  },
  playButtonReceived: {
    backgroundColor: "rgba(255, 255, 255, 0.2)",
  },
  waveformWrapper: {
    flex: 1,
    height: 24,
    justifyContent: "center",
    marginRight: 8,
  },
  waveformWrapperReceived: {
    // No specific style needed, inherits flex
  },
  waveformInteractiveArea: {
    flex: 1,
    height: "100%",
    justifyContent: "center",
    overflow: "hidden",
  },
  waveformInteractiveAreaReceived: {
    // No specific style needed
  },
  playhead: {
    position: "absolute",
    top: 2,
    bottom: 2,
    width: 2,
    borderRadius: 1,
    zIndex: 10,
  },
  durationContainer: {
    justifyContent: "center",
    alignItems: "center",
    minWidth: 32,
    marginRight: 8,
  },
  durationContainerUser: {
    // No specific style needed for user messages in row layout
  },
  duration: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  statusContainer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 4,
    alignSelf: "flex-end",
    marginBottom: -4,
  },
  loadingText: {
    fontSize: 12,
    marginLeft: 8,
  },
  retryButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: "rgba(255, 255, 255, 0.2)",
    justifyContent: "center",
    alignItems: "center",
    marginRight: 8,
  },
  errorText: {
    fontSize: 12,
    fontWeight: "500",
  },
  errorSubtext: {
    fontSize: 10,
    marginTop: 2,
  },
  uploadProgressBar: {
    flex: 1,
    height: 4,
    backgroundColor: "rgba(255, 255, 255, 0.3)",
    borderRadius: 2,
    overflow: "hidden",
    marginHorizontal: 8,
  },
  uploadProgressFill: {
    height: "100%",
    borderRadius: 2,
  },
});
