import { StyleSheet } from "react-native";

export const styles = StyleSheet.create({
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    // 12 = the ChatInput footer's paddingHorizontal, so the back button (left) and
    // avatar (right) line up vertically with the attachment + send buttons below.
    paddingHorizontal: 12,
    // 0 so the header height equals the 48px side buttons exactly (= HEADER_HEIGHT).
    paddingVertical: 0,
    backgroundColor: "transparent",
    gap: 12,
    zIndex: 10,
    position: "absolute",
    // top is now set dynamically via inline style using safe area insets
    left: 0,
    right: 0,
  },
  headerGlassButton: {
    width: 48,
    height: 48,
    borderRadius: 24,
    justifyContent: "center",
    alignItems: "center",
    overflow: "hidden",
  },
  headerAvatarButton: {
    width: 48,
    height: 48,
    justifyContent: "center",
    alignItems: "center",
    overflow: "hidden",
  },
  headerButtonContent: {
    width: "100%",
    height: "100%",
    justifyContent: "center",
    alignItems: "center",
  },
  headerCenter: {
    flex: 1,
    alignItems: "center",
  },
  headerInfoContainer: {
    // The pill fits its content and sits centred between the side buttons: the
    // avatar at its left, the name and status read left to right beside it.
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    // No margin of its own: the header's 12 gap already keeps it off the side buttons, and on a
    // 390-wide iPhone with three call buttons the 8 a side left the name ~48 wide ("Joh…", the
    // status wrapped).
  },
  headerInfoGlass: {
    // The avatar hugs the pill's left end: a 40 avatar in a 48 pill leaves
    // 4 all round, and the pill's radius is half its height, so its round end wraps the
    // round avatar. The text keeps 12 on the right.
    paddingLeft: 4,
    paddingRight: 12,
    // Match the 48px side buttons so the center title pill is the same height as
    // the back button and the call buttons.
    minHeight: 48,
    paddingVertical: 4,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  headerText: {
    alignItems: "flex-start",
    flexShrink: 1,
  },
  headerInfoRow: {
    flexDirection: "row",
    alignItems: "center",
  },
  inlineAvatar: {
    marginRight: 10,
  },
  callButtons: {
    flexDirection: "row",
    gap: 8,
  },
  rightSpacer: {
    width: 48,
  },
  contactName: {
    // Same size as the RoomSlider roomName (15); a touch bolder (600 vs 500).
    fontSize: 15,
    fontWeight: "600",
    maxWidth: 200,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-start",
    marginTop: 1,
    gap: 4,
  },
  onlineDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  onlineStatus: {
    fontSize: 11,
  },
});
