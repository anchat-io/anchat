/**
 * What the phone's call screen is given of a call's people (forensic finding F7, "Show in
 * notifications"): CallKit's caller and handle on the iPhone, and whether its
 * calls go to the Phone app's Recents. EVERY name or handle `CallKeepService.ios.ts` hands
 * react-native-callkeep (`displayIncomingCall`, `startCall`, `updateDisplay`) goes through
 * `callKitIdentity`, and its provider's `includesCallsInRecents` through `callKitRecents`; the
 * native PushKit path (the AppDelegate, `withPushKitAppDelegate.js`) reads the same setting itself.
 *
 *  - Name: the name the app holds, and the handle the caller gave (an id, never a phone number).
 *  - Nothing: "AnChat" as the caller, the call's own random id as the handle (it names nobody), and
 *    no call in Recents: what the OS keeps of a call is what it was shown.
 *
 * A setting that cannot be read is Nothing (the native stores' rule), said by name; an unknown
 * stored value is Nothing too (`readShownSetting`). Android has no ConnectionService: its ring is
 * the native `CallNotifications`, which reads the setting itself.
 */

import { logger } from "@/infrastructure/logger";
import { namesShownSetting } from "@/infrastructure/notify/notificationShown";

/** CallKit's caller under Nothing: the app's name, as the native ring's (`hiddenCaller`). */
export const HIDDEN_CALLER = "AnChat";

/** Whether CallKit may be given a name now. Unreadable: no, said. */
function callKitNamesShown(at: string): boolean {
  try {
    return namesShownSetting(at);
  } catch (err) {
    logger.error("notify.shown_setting_unreadable", err, { at });
    return false;
  }
}

/**
 * The caller (or callee) name and the handle CallKit is given for the call `callId`. `handle` is
 * what the caller of this function would give under Name (a user id, or the call id).
 */
export function callKitIdentity(
  at: string,
  callId: string,
  name: string,
  handle: string,
): { name: string; handle: string } {
  // MUTATION: the setting not read — "Nothing" still puts the caller's name on the lock screen.
  if (!callKitNamesShown(at)) return { name: HIDDEN_CALLER, handle: callId };
  return { name, handle };
}

/** The provider's `includesCallsInRecents`: what the app asked for, and never under Nothing. */
export function callKitRecents(requested: boolean): boolean {
  // MUTATION: Recents kept under Nothing — the Phone app lists every call by name.
  return requested && callKitNamesShown("callkit_recents");
}
