import { StyleSheet } from "react-native";

export const styles = StyleSheet.create({
  container: {
    flexDirection: "row",
    flexWrap: "wrap",
    marginTop: 4,
    marginBottom: 2,
    maxWidth: "100%",
  },
  userContainer: {
    justifyContent: "flex-end",
    alignSelf: "flex-end",
    paddingRight: 4,
  },
  otherContainer: {
    justifyContent: "flex-start",
  },
  pillWrapper: {
    borderRadius: 18,
    overflow: "hidden",
  },
  reactionPill: {
    position: "relative",
    borderRadius: 18,
    paddingHorizontal: 10,
    paddingVertical: 2,
    marginRight: 5,
    marginBottom: 3,
    minHeight: 32,
    justifyContent: "center",
    alignItems: "center",
  },
  reactionPillActive: {
    // Active styling handled by glass effect
  },
  pillContent: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  reactionInner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  emoji: {
    fontSize: 18,
    lineHeight: 20,
  },
  avatarRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  miniAvatar: {
    width: 26,
    height: 26,
    borderRadius: 13,
    overflow: "hidden",
    // Center the smaller inner UserAvatar (24px) inside the 26px wrapper so
    // it lines up with the emoji baseline. Without this, the avatar sits at
    // the top-left of the wrapper and looks slightly high.
    justifyContent: "center",
    alignItems: "center",
  },
  miniAvatarOverlap: {
    marginLeft: -9,
  },
  miniAvatarImage: {
    width: "100%",
    height: "100%",
  },
  miniAvatarPlaceholder: {
    width: "100%",
    height: "100%",
  },
  miniAvatarInitials: {
    color: "#FFFFFF",
    fontSize: 10,
    fontWeight: "600",
    lineHeight: 12,
  },
  countCircle: {
    width: 22,
    height: 22,
    borderRadius: 11,
    justifyContent: "center",
    alignItems: "center",
    borderWidth: 1.5,
    borderColor: "rgba(255, 255, 255, 0.8)",
  },
  countCircleText: {
    fontSize: 11,
    fontWeight: "800",
    color: "#FFFFFF",
  },
  countBadge: {
    position: "absolute",
    top: -5,
    right: -7,
    borderRadius: 9,
    paddingHorizontal: 4,
    paddingVertical: 1,
    minWidth: 16,
    height: 16,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 10,
  },
  countBadgeActive: {
    // Active badge styling handled inline
  },
  countText: {
    fontSize: 9,
    fontWeight: "700",
    lineHeight: 11,
  },
  moreButton: {
    borderRadius: 18,
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginRight: 5,
    marginBottom: 3,
    minHeight: 30,
    justifyContent: "center",
    alignItems: "center",
  },
  moreButtonGlass: {
    borderRadius: 18,
    paddingHorizontal: 10,
    paddingVertical: 6,
    minHeight: 30,
    justifyContent: "center",
    alignItems: "center",
  },
  moreText: {
    fontSize: 11,
    fontWeight: "600",
  },
  modalOverlay: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  modalContainer: {
    width: "85%",
    maxWidth: 340,
    alignItems: "center",
  },
  floatingEmojiWrapper: {
    width: 60,
    height: 60,
    marginBottom: -25,
    zIndex: 10,
    position: "relative",
  },
  floatingEmojiContainer: {
    width: "100%",
    height: "100%",
    borderRadius: 30,
    justifyContent: "center",
    alignItems: "center",
    overflow: "hidden",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 8,
    elevation: 10,
  },
  modalBlur: {
    width: "100%",
    borderRadius: 24,
    overflow: "hidden",
  },
  // Android: solid dark fill behind the (weak) BlurView so the popup reads as
  // dark as the long-press action menu.
  modalBlurAndroidFill: {
    backgroundColor: "rgba(40,40,40,0.95)",
  },
  modalContent: {
    padding: 24,
    paddingTop: 35,
    maxHeight: 400,
  },
  modalStats: {
    position: "absolute",
    top: 15,
    right: 24,
    zIndex: 20,
  },
  modalCountCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  modalCountTextLarge: {
    fontSize: 14,
    fontWeight: "800",
  },
  modalEmoji: {
    fontSize: 32,
  },
  userList: {
    paddingVertical: 8,
  },
  userItem: {
    flexDirection: "row",
    alignItems: "center",
    marginBottom: 16,
    gap: 12,
  },
  userInfo: {
    flex: 1,
    justifyContent: "center",
  },
  username: {
    fontSize: 15,
    fontWeight: "600",
  },
  reactionTime: {
    fontSize: 12,
    marginTop: 1,
  },
});
