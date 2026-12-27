/**
 * The App Store build's push transport: APNs, direct (no proxy). The device
 * registers its native APNs token; Apple delivers, and the Notification Service
 * Extension composes what is shown. The PushKit (VoIP) token is a second
 * registration the hook holds, because CallKit hands it over on its own clock.
 */
import type { PushChannel } from "../pushTypes";

export const pushChannel = {
  id: "appstore",
  provider: "apns",
  sentinel: "ANCHAT_PUSH_SENTINEL_APNS",
  holdsOwnConnection: false,
  async resolveRegistration() {
    // Imported when asked, not at load: the service reads the permissions
    // module, which reads this channel (does this build have the battery
    // permission at all?), and a load-time import would close that circle.
    const { PushNotificationService } = await import("@/services/PushNotificationService");
    // Native APNs token (hex string). The gateway's APNs provider dispatches
    // directly to Apple. Null on a simulator or without the permission.
    const native = await PushNotificationService.getNativeDevicePushToken();
    if (!native || native.type !== "ios") return null;
    return { provider: "apns", token: native.token };
  },
  // Apple holds the connection: the device has no receiver of its own to start
  // or stop, and the token is the same until the app is reinstalled.
  async syncReceiver() {},
  async stopReceiver() {},
  // Nothing of the transport is kept by the app.
  async forgetRegistrations() {},
  onRegistrationReplaced: () => () => {},
} satisfies PushChannel;
