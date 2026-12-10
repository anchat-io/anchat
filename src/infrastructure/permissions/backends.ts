/**
 * Where each permission is read and asked on the OS. Nothing outside this file
 * (and `permissions.ts`, its only caller) talks to an expo permission API, so a
 * prompt can be spent from exactly one place.
 *
 * `read` never shows a prompt. `request` is the call that may.
 */
import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";
import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import * as ImagePicker from "expo-image-picker";
import * as MediaLibrary from "expo-media-library";
import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from "expo-audio";
import {
  canNtfyUseFullScreenIntent,
  isNtfyIgnoringBatteryOptimizations,
  requestNtfyIgnoreBatteryOptimizations,
  requestNtfyUseFullScreenIntent,
} from "anchat-ntfy";
import { pushChannel } from "@/channels/push";
import type { PermissionKind, PermissionStatus } from "./types";

export interface PermissionBackend {
  read(): Promise<PermissionStatus>;
  /** Shows the OS prompt, or for the two Android special accesses opens their system page. */
  request(): Promise<PermissionStatus>;
}

/** The shape every expo permission response shares. */
interface ExpoResponse {
  status: string;
  canAskAgain: boolean;
}

function fromExpo(response: ExpoResponse): PermissionStatus {
  if (response.status === "granted") return { state: "granted" };
  if (response.status === "undetermined") return { state: "undetermined" };
  return { state: "denied", canAskAgain: response.canAskAgain };
}

/**
 * Special accesses have no prompt: the system page is always reachable, so a
 * refusal is never "final" for them.
 */
function fromSpecialAccess(granted: boolean): PermissionStatus {
  return granted ? { state: "granted" } : { state: "denied", canAskAgain: true };
}

const SAVE_ONLY = true; // add-only library access: saving never needs to read the library

const BACKENDS: Record<PermissionKind, PermissionBackend> = {
  notifications: {
    read: async () => fromExpo(await Notifications.getPermissionsAsync()),
    request: async () => {
      beginAppExcursion("permission");
      return fromExpo(await Notifications.requestPermissionsAsync());
    },
  },
  microphone: {
    read: async () => fromExpo(await getRecordingPermissionsAsync()),
    request: async () => {
      beginAppExcursion("permission");
      return fromExpo(await requestRecordingPermissionsAsync());
    },
  },
  camera: {
    read: async () => fromExpo(await ImagePicker.getCameraPermissionsAsync()),
    request: async () => {
      beginAppExcursion("permission");
      return fromExpo(await ImagePicker.requestCameraPermissionsAsync());
    },
  },
  photosSave: {
    read: async () => fromExpo(await MediaLibrary.getPermissionsAsync(SAVE_ONLY)),
    request: async () => {
      beginAppExcursion("permission");
      return fromExpo(await MediaLibrary.requestPermissionsAsync(SAVE_ONLY));
    },
  },
  fullScreenIntent: {
    read: async () => fromSpecialAccess(await canNtfyUseFullScreenIntent()),
    request: async () => {
      await requestNtfyUseFullScreenIntent();
      return fromSpecialAccess(await canNtfyUseFullScreenIntent());
    },
  },
  batteryOptimization: {
    read: async () => fromSpecialAccess(await isNtfyIgnoringBatteryOptimizations()),
    request: async () => {
      await requestNtfyIgnoreBatteryOptimizations();
      return fromSpecialAccess(await isNtfyIgnoringBatteryOptimizations());
    },
  },
};

const ANDROID_ONLY: ReadonlySet<PermissionKind> = new Set([
  "fullScreenIntent",
  "batteryOptimization",
]);

/**
 * Does this build have the permission at all? The battery exemption is the need
 * of a build that keeps its own push connection open (the APK's ntfy stream):
 * the Google Play build is woken by FCM, declares no such permission
 * (plugins/withPushChannel.js) and must not ask for it (Play policy), so there
 * it is absent, like an Android-only permission on iOS, never "granted".
 */
export function isAvailableOnThisPlatform(kind: PermissionKind): boolean {
  if (ANDROID_ONLY.has(kind) && Platform.OS !== "android") return false;
  if (kind === "batteryOptimization") return pushChannel.holdsOwnConnection;
  return true;
}

export function backendOf(kind: PermissionKind): PermissionBackend {
  return BACKENDS[kind];
}
