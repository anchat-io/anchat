/**
 * The app's alert, callable from anywhere.
 *
 *   import { showAlert } from "@/shared/alert";
 *   showAlert("Title", "Message", [{ text: "Cancel", style: "cancel" }, { text: "OK", onPress }]);
 *
 * Every alert in the app goes through this function, and this is the ONE place
 * that decides how it is drawn, by platform:
 *
 *   - iOS: the system alert (React Native's `Alert.alert`), as it always was —
 *     immediately, with the same title, message, buttons and their styles and
 *     callbacks; `cancelable` / `onDismiss` are passed as its options.
 *     `aboveCover` needs nothing: a native alert is an OS window, above every
 *     in-tree cover. Nothing waits for the host.
 *   - Android: the app's themed alert (`ThemedAlert`, the dark modal with the
 *     app's buttons), drawn by ONE host, `AlertProvider`
 *     (src/contexts/AlertContext.tsx), mounted once at the root. The owner saw
 *     Android's grey Material dialog in the middle of the app's own screens.
 *     Alerts are shown one at a time, in the order asked: a second alert waits
 *     for the first to be answered (the themed one used to REPLACE the one on
 *     screen, and its buttons with it).
 *
 * Nothing else in src/ imports React Native's `Alert`
 * (tests/specs/no-native-alert.test.ts, and eslint): a call site never chooses.
 * The signature is `Alert.alert`'s (title, message, buttons, options).
 */

// The one allowed import of React Native's Alert: the iOS half of showAlert.
// Everything else calls showAlert (eslint, tests/specs/no-native-alert.test.ts).
// eslint-disable-next-line no-restricted-imports
import { Alert as NativeAlert, Platform } from "react-native";

import { logger } from "@/infrastructure/logger";

export interface AlertButton {
  text: string;
  onPress?: () => void;
  style?: "default" | "cancel" | "destructive";
}

export interface AlertOptions {
  /**
   * Android: whether the alert can be closed without a button, by a tap outside
   * it or the back button (default true); a tap outside presses the "cancel"
   * button when there is one. False: only a button closes it. Passed to the
   * native alert on iOS, which ignores it (an iOS alert is closed by a button).
   */
  cancelable?: boolean;
  /** Called when the alert was closed without a button (React Native's `onDismiss`). */
  onDismiss?: () => void;
  /**
   * Android: draw the alert above the in-tree covers (the app lock, the removed-device
   * and admission screens, the waiting and refused screens). Every other alert
   * is hidden while a cover is up (a native modal composites above the
   * whole React root) and comes back when it lowers. Only a cover's OWN alert
   * passes this: the lock's "Forgot PIN?", the removed device's
   * sign-out, the admission screen's answers.
   */
  aboveCover?: boolean;
}

export interface AlertRequest {
  id: number;
  title: string;
  message?: string;
  buttons: AlertButton[];
  options: AlertOptions;
}

type AlertHost = (request: AlertRequest) => void;

// A STACK of registered hosts, one per mounted AlertProvider. Normally there is
// exactly one. But on GrapheneOS the app can briefly run TWO React trees at cold
// start (duplicate MainActivity), so two AlertProviders mount and each
// registers here. With a single slot, the stale tree's provider unmounting would
// drop the SURVIVING provider's registration. A stack keeps a live
// host as long as ANY provider is mounted, in any mount/unmount order.
let hosts: AlertHost[] = [];

// Alerts asked for before any host mounted (a boot path that fails before the
// provider tree is up). They are handed to the first host that registers, in
// order — never dropped, and never shown as the system's dialog instead.
let waiting: AlertRequest[] = [];

let nextId = 1;

/** iOS: the system alert, at once. Only the options it knows are passed on. */
function showNative(
  title: string,
  message: string | undefined,
  buttons: AlertButton[] | undefined,
  options: AlertOptions | undefined,
): void {
  const native: { cancelable?: boolean; onDismiss?: () => void } = {};
  if (options?.cancelable !== undefined) native.cancelable = options.cancelable;
  if (options?.onDismiss) native.onDismiss = options.onDismiss;
  if (Object.keys(native).length > 0) NativeAlert.alert(title, message, buttons, native);
  else NativeAlert.alert(title, message, buttons);
}

/**
 * Register the host that draws alerts (AlertProvider, on mount). Returns the
 * unregister, which removes THIS host only.
 */
export function registerAlertHost(host: AlertHost): () => void {
  hosts = hosts.filter(h => h !== host);
  hosts.push(host);
  if (waiting.length > 0) {
    const held = waiting;
    waiting = [];
    for (const request of held) host(request);
  }
  return () => {
    hosts = hosts.filter(h => h !== host);
  };
}

/** Show the app's alert: native on iOS, themed on Android. With no buttons, one "OK". */
export function showAlert(
  title: string,
  message?: string,
  buttons?: AlertButton[],
  options?: AlertOptions,
): void {
  // Every alert leaves a line, so an error seen on a screen is one search in the log. The
  // title only: a message can carry what the user typed or a peer's words.
  // MUTATION: the message logged too — a peer's text in the device log.
  logger.info("alert.shown", { title });
  if (Platform.OS === "ios") {
    showNative(title, message, buttons, options);
    return;
  }
  const request: AlertRequest = {
    id: nextId++,
    title,
    message,
    buttons: buttons && buttons.length > 0 ? buttons : [{ text: "OK", style: "default" }],
    options: options ?? {},
  };
  const host = hosts[hosts.length - 1];
  if (host) host(request);
  else waiting.push(request);
}
