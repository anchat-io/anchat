/**
 * The Google Play build's native FCM module (`modules-play/anchat-fcm`,
 * `AnchatFcm`): the token this device registers, the event when FCM replaces it,
 * its deletion. Receiving needs no JavaScript: the module's
 * `FirebaseMessagingService` hands each message's wake to the same native
 * dispatch an ntfy message gets in the APK.
 *
 * Only a Play build links the module (plugins/withPushChannel.js) and only a
 * Play bundle holds this file (Metro blocks `src/channels/play` for the others).
 * A Play build without it is a build made wrong: `requireNativeModule` throws by
 * name, and nothing here answers for a module that is not there.
 */
import { requireNativeModule } from "expo";

interface NativeFcm {
  getToken(): Promise<string>;
  deleteToken(): Promise<void>;
  addListener(event: "onNewToken", listener: (e: { token: string }) => void): { remove(): void };
}

const native = (): NativeFcm => requireNativeModule<NativeFcm>("AnchatFcm");

/** This device's FCM registration token; FCM mints one when it has none. */
export function getFcmToken(): Promise<string> {
  return native().getToken();
}

/** FCM forgets this device's token: nothing addressed to it is delivered any more. */
export function deleteFcmToken(): Promise<void> {
  return native().deleteToken();
}

/** FCM replaced the token while the app runs. Returns the disposer. */
export function addFcmTokenListener(listener: (token: string) => void): () => void {
  const sub = native().addListener("onNewToken", e => listener(e.token));
  return () => sub.remove();
}
