import type { Theme } from "@/ui/theme";
import { StyleSheet } from "react-native";

export const createStyles = (theme?: Theme) => {
  return StyleSheet.create({
    /** I-6: holds the real text and the scramble over it; clips a scramble that wraps longer. */
    revealBox: {
      position: "relative",
      overflow: "hidden",
    },
    messageContainer: {
      marginVertical: 4,
      position: "relative",
      overflow: "visible",
      width: "100%",
    },
    userMessageContainer: {
      alignItems: "flex-end",
    },
    otherMessageContainer: {
      alignItems: "flex-start",
      flexDirection: "row",
    },
    messageAvatarContainer: {
      marginRight: 8,
      marginTop: 4,
    },
    messageBubble: {
      paddingHorizontal: 12,
      paddingVertical: 8,
      maxWidth: "90%",
      minWidth: 60,
      borderRadius: 18,
    },
    messageContentWrapper: {
      flexDirection: "column",
    },
    // Jump pushpin overlay: absolutely centered over the message content, so it
    // pops in the middle of the bubble without affecting any layout.
    jumpPin: {
      position: "absolute",
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      alignItems: "center",
      justifyContent: "center",
      zIndex: 20,
    },
    jumpPinAvatarOffset: {
      left: 40,
    },
    userBubble: {
      maxWidth: "100%",
      overflow: "visible",
      alignSelf: "flex-end",
      backgroundColor: "#0081FF",
      borderRadius: 20,
      borderWidth: 0,
    },
    userBubbleInner: {
      borderRadius: 20,
      borderWidth: 0,
      overflow: "hidden",
      alignSelf: "stretch",
    },
    otherBubble: {
      maxWidth: "100%",
      overflow: "visible",
    },
    otherBubbleInner: {
      // borderRadius: 20,
      // borderWidth: 0,
      // overflow: "hidden",
      // alignSelf: "flex-start",
    },
    messageText: {
      fontSize: 16,
      lineHeight: 20,
    },
    inlineMessageTime: {
      fontSize: 11,
      fontWeight: "400",
      marginRight: 4,
    },
    inlineStatusContainer: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "flex-end",
      alignSelf: "flex-end",
      marginTop: 4,
      paddingBottom: 1,
    },
    ghostText: {
      color: "transparent",
    },
    timestampContainer: {
      position: "absolute",
      right: -70, // Position outside the bubble
      top: "50%",
      paddingHorizontal: 4,
      zIndex: 10,
      overflow: "visible",
    },
    timestampText: {
      fontSize: 11,
      fontWeight: "500",
      textAlign: "center",
    },
    userMessageContent: {
      flexDirection: "column",
      alignItems: "flex-end",
      justifyContent: "flex-end",
      alignSelf: "flex-end",
    },
    otherMessageContent: {
      flexDirection: "row",
      alignItems: "flex-start",
      justifyContent: "flex-start",
      maxWidth: "100%",
    },
    messageWrapper: {
      flexDirection: "column",
      maxWidth: "100%",
    },
    reactionsWrapper: {
      maxWidth: "100%",
    },
    /** Why a message of ours did not go out, when the reason is one to say. */
    failureNote: {
      alignSelf: "flex-end",
      marginTop: 4,
      marginRight: 4,
      fontSize: 12,
      color: theme?.colors.error,
    },
    /** The one action a message that did not go out offers. */
    failureAction: {
      alignSelf: "flex-end",
      marginTop: 2,
      marginRight: 4,
      fontSize: 13,
      fontWeight: "600",
      color: theme?.colors.primary,
    },
    userReactionsWrapper: {
      alignItems: "flex-end",
    },
    otherReactionsWrapper: {},
    groupChatReactionsWrapper: {},
    senderNameContainer: {
      flexDirection: "row",
      alignItems: "center",
      marginBottom: 2,
      marginLeft: 0,
    },
    senderName: {
      fontSize: 13,
      fontWeight: "700",
      marginRight: 4,
    },
    verifiedTick: {
      marginLeft: 0,
    },
    mentionText: {
      color: "#A1E3FF",
      fontSize: 16,
    },
    // Selection mode styles
    selectionModeContainer: {
      paddingLeft: 36,
    },
    selectionModeContainerUser: {
      paddingRight: 36,
    },
    selectionCheckbox: {
      position: "absolute",
      top: "50%",
      zIndex: 10,
      width: 28,
      height: 28,
      justifyContent: "center",
      alignItems: "center",
    },
    selectionCheckboxOther: {
      left: 4,
    },
    selectionCheckboxUser: {
      right: 4,
    },
    selectedHighlight: {
      backgroundColor: "rgba(0, 206, 209, 0.12)",
      borderRadius: 16,
    },
  });
};
