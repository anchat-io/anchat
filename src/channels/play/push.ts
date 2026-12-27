/**
 * The Google Play build's push transport: FCM. The device registers its FCM
 * token with the gateway (provider `fcm`, the same `device_id` as every
 * registration of this device: one row per device, and re-registering replaces
 * the provider and the token). The gateway sends a data-only, high-priority
 * message whose `data.wake` is the wake's JSON; the native module dispatches it
 * (modules-play/anchat-fcm). The app holds no connection of its own: no ntfy
 * service, no battery exemption.
 */
import { addFcmTokenListener, deleteFcmToken, getFcmToken } from "./fcm";
import type { PushChannel } from "../pushTypes";

export const pushChannel = {
  id: "play",
  provider: "fcm",
  sentinel: "ANCHAT_PUSH_SENTINEL_FCM",
  holdsOwnConnection: false,
  async resolveRegistration() {
    // Asked at every registration: a token FCM replaced while the app was not
    // running is found here, with no copy of it kept anywhere to go stale.
    return { provider: "fcm", token: await getFcmToken() };
  },
  // Google holds the connection: turning notifications off is the server no
  // longer sending (the `notifications_enabled` column), with nothing to stop here.
  async syncReceiver() {},
  // A token outlives a logout until FCM is told to forget it, and a row the
  // gateway could not be asked to delete (a forced logout) would keep reaching
  // this phone. Deleting the token is what "stop listening" is on FCM; the next
  // registration is handed a new one.
  async stopReceiver() {
    await deleteFcmToken();
  },
  // Nothing of the transport is kept by the app.
  async forgetRegistrations() {},
  onRegistrationReplaced: listener => addFcmTokenListener(() => listener()),
} satisfies PushChannel;
