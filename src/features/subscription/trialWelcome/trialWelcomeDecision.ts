/**
 * Whether the trial welcome shows now — the decision, pure, so
 * every case can be held without a renderer.
 *
 * It shows only when a welcome is owed AND the screen is the user's: they are on
 * the chat list, the device serves the account, nothing covers or occupies the
 * app (the lock, the admission and removed-device covers, a call), and the
 * first-run permissions step is over. `reason` names the first that says no.
 */
import type { PendingWelcome } from "./pendingWelcome";

export interface WelcomeInput {
  pending: PendingWelcome | null;
  /** This device serves its account (`useDeviceServing`). */
  deviceServing: boolean;
  /** Any cover: the lock screen, the admission screens, the removed-device notice. */
  covered: boolean;
  /** A call is on (ringing, connecting, live, minimised). */
  callActive: boolean;
  /** The chats tab is the route in front. */
  onChatList: boolean;
  /** The first-run permissions step is finished on this install. */
  permissionsDone: boolean;
}

type WelcomeHiddenReason =
  | "nothing_pending"
  | "device_not_serving"
  | "covered"
  | "call_active"
  | "not_on_chat_list"
  | "permissions_pending";

export type WelcomeVerdict =
  { show: true; welcome: PendingWelcome } | { show: false; reason: WelcomeHiddenReason };

export function trialWelcomeVerdict(input: WelcomeInput): WelcomeVerdict {
  if (!input.pending) return { show: false, reason: "nothing_pending" };
  if (!input.deviceServing) return { show: false, reason: "device_not_serving" };
  if (input.covered) return { show: false, reason: "covered" };
  if (input.callActive) return { show: false, reason: "call_active" };
  if (!input.onChatList) return { show: false, reason: "not_on_chat_list" };
  if (!input.permissionsDone) return { show: false, reason: "permissions_pending" };
  return { show: true, welcome: input.pending };
}

/**
 * Whether the route in front is the chats tab. Two files resolve to the pathname
 * "/" (`app/index.tsx`, the entry redirect, and `app/(tabs)/index.tsx`), so the
 * pathname cannot say; the segments can: the tab group, and nothing after it
 * (`index` is not a segment; another tab adds its name).
 */
export function isChatListRoute(segments: readonly string[]): boolean {
  return segments.length === 1 && segments[0] === "(tabs)";
}
