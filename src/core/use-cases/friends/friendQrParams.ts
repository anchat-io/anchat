/**
 * The friend QR link's parameters, in the order the link writes them. A leaf, so
 * the door the system opens the app through (`+native-intent`) can read a friend
 * code without loading what a scan becomes.
 */
export const FRIEND_QR_PARAMS = ["u", "v", "i", "x", "d", "s", "f"] as const;
export type FriendQrParam = (typeof FRIEND_QR_PARAMS)[number];
