/**
 * PendingInvitationsSection Styles
 *
 * One calm card: the app's quiet surface and a hairline, the amber kept to the
 * icon's tile only; the list opens inside the same card, its rows plain with a hairline above.
 */

import { StyleSheet } from "react-native";

const AMBER = "#FF9500";
const TILE = 36;

export const styles = StyleSheet.create({
  container: {
    // 14 above it, as the buttons' row keeps above itself; the tabs keep 14 above them, so
    // the card sits evenly.
    marginTop: 14,
    marginBottom: 0,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    backgroundColor: "rgba(255, 255, 255, 0.05)",
    overflow: "hidden",
  },
  header: {
    paddingVertical: 12,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  headerExpanded: {},
  iconTile: {
    width: TILE,
    height: TILE,
    borderRadius: TILE / 2,
    backgroundColor: `${AMBER}26`,
    alignItems: "center",
    justifyContent: "center",
  },
  headerTextContainer: {
    flex: 1,
  },
  headerTitle: {
    fontWeight: "600",
    fontSize: 15,
  },
  headerSubtitle: {
    fontSize: 13,
    marginTop: 2,
  },
  listContainer: {},
  userItem: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  userItemBorder: {},
  userInfo: {
    flex: 1,
    marginLeft: 12,
  },
  userName: {
    fontWeight: "500",
    fontSize: 15,
  },
  userHandle: {
    fontSize: 13,
  },
  cancelButton: {
    backgroundColor: "rgba(255, 59, 48, 0.12)",
    borderColor: "rgba(255, 59, 48, 0.45)",
    borderWidth: StyleSheet.hairlineWidth * 2,
    borderRadius: 14,
    height: 28,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelButtonText: {
    color: "#FF3B30",
    fontWeight: "600",
    fontSize: 13,
  },
});
