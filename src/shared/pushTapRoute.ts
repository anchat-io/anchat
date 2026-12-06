/**
 * Push-tap routing — ONE contract shared by the iOS/APNs response handlers and
 * the Android/ntfy tap consumers.
 *
 * Both platforms carry the server's `type` (group_invitation / message_request /
 * "" for a chat message); resolving the route here — in a single place — is what
 * keeps the two tap paths from drifting. The Android ntfy path historically
 * ignored `type` and opened /chat for an invitation, unlike iOS which branched on
 * data.type, and the four iOS branches each inlined their own destination before
 * they were collapsed onto this.
 *
 * Lives in `shared/` rather than beside its callers because it is pure: no React,
 * no navigation, no I/O. That is also what makes it testable — the callers sit in
 * a hook that pulls in react-native, expo-notifications and the ntfy native
 * module, none of which load in a Node test.
 */

export type PushTapData = {
  type?: string;
  conversationId?: string;
  messageId?: string;
  roomConversationId?: string;
  /** The device's tag (every wake carries one): mapped to an account on this phone. */
  t?: string;
  /**
   * The account an Android notification was posted for: the one its wake's tag mapped to on
   * this phone when it was posted, carried by the tap (`MessageNotifications.EXTRA_ACCOUNT_ID`).
   * Local only; no wake carries an account. Empty from a build before it.
   */
  accountId?: string;
  /**
   * A `deposit` notification the iOS extension composed about requests or invitations only:
   * `"request"` or `"invitation"` (`DepositTeller.Told`). Read by `depositTapHintRoute` alone.
   */
  told?: string;
};

/**
 * Notification types of a Space (`space_started` from
 * serverless/space-push-broadcaster, the only Space push the servers send). The
 * family is the `space_` prefix: a Space is announced to the group's members, and
 * what they want on the tap is the group's info, where the Space is, not the chat.
 */
export function isSpaceTapType(type?: string): boolean {
  return type !== undefined && type.startsWith("space_");
}

/** Notification types that open the requests inbox rather than a chat. */
export function isRequestTapType(type?: string): boolean {
  return type === "message_request" || type === "group_invitation" || type === "join_request";
}

/**
 * The route a push tap should open, or null when there is nothing actionable.
 * `subscription` → the Settings tab (account / subscription management);
 * `call.missed` → the Calls tab; `message_request` / `group_invitation` → the
 * requests inbox; `security_alert` → the account's devices; a Space (`space_*`) → the group's info, `/group/<id>`; otherwise the chat (carrying messageId + roomConversationId as
 * query params, so a room message opens the parent group with the room
 * selected).
 */
export function resolvePushTapRoute(data: PushTapData | null | undefined): string | null {
  // A push with no data at all: the `deposit` wake's placeholder alert on iOS
  // (until Orama lets the extension compose) names
  // nothing, so its tap leads nowhere. It threw here.
  if (!data) return null;
  if (data.type === "subscription") return "/settings";
  // A missed-call notification opens the call log, not the chat —
  // even though the payload carries a conversationId (which is what the
  // fall-through below would otherwise use). MUST stay above that branch.
  if (data.type === "call.missed") return "/calls";
  if (isRequestTapType(data.type)) return "/message-requests";
  // The content-free `security_alert` wake (a join request, a recovery
  // started, wrong recovery words) names nothing, so its tap opens the account's
  // devices, where each of those is reviewed. Both native tap paths carry the
  // wake's `type` (Android EXTRA_TYPE, iOS the wake as the notification's data).
  if (data.type === "security_alert") return "/settings/my-devices";
  // A reviewer's wake names no report; the review is the operator's page,
  // never the app, so the tap opens the app and nothing in it.
  if (data.type === "reports_pending") return null;
  // A Space push carries the group's conversationId like a message
  // does, so it MUST sit above the chat fall-through. Without a conversationId
  // there is no group to open, and it falls to null like any other empty tap.
  if (isSpaceTapType(data.type)) {
    return data.conversationId ? `/group/${data.conversationId}` : null;
  }
  if (data.conversationId) {
    // Only TRUTHY values become params. The server sends roomConversationId as
    // the empty string for a non-room message rather than omitting it, and the
    // screen reads the param's ABSENCE as "General" — so emitting `?room=` for
    // an empty room would leave a General push sitting in whatever room was
    // open, looking at a conversation the target message is not in.
    const params = new URLSearchParams();
    if (data.messageId) params.set("messageId", data.messageId);
    if (data.roomConversationId) params.set("roomConversationId", data.roomConversationId);
    const qs = params.toString();
    return `/chat/${data.conversationId}${qs ? `?${qs}` : ""}`;
  }
  return null;
}
