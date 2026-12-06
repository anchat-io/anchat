/**
 * What each permission is called and why AnChat asks, in the app's voice. One
 * place: the setup step's cards, the Settings rows and the "turned off" sheet
 * read the same words.
 */
import type { PermissionKind } from "./types";

export interface PermissionCopy {
  label: string;
  /** One line on the setup card: why AnChat wants it. */
  why: string;
  /** The setup card's button: the OS prompt, or for the special accesses their system page. */
  allowLabel: string;
  /** The sheet title at an action that needs it. */
  deniedTitle: string;
  /** The sheet body: what AnChat could not do, and where to turn it on. */
  deniedBody: string;
}

const ALLOW_LABEL = "Allow";
const OPEN_SYSTEM_PAGE_LABEL = "Open settings";

export const PERMISSION_COPY: Record<PermissionKind, PermissionCopy> = {
  notifications: {
    label: "Notifications",
    why: "Know when a message or a call arrives while AnChat is closed.",
    allowLabel: ALLOW_LABEL,
    deniedTitle: "Notifications are off",
    deniedBody:
      "AnChat needs notifications to tell you about new messages and calls. Open Settings to turn them on.",
  },
  microphone: {
    label: "Microphone",
    why: "Record voice memos and be heard on calls.",
    allowLabel: ALLOW_LABEL,
    deniedTitle: "Microphone access needed",
    deniedBody: "AnChat needs the microphone to record. Open Settings to turn it on.",
  },
  camera: {
    label: "Camera",
    why: "Take photos to send, scan a safety number and video call.",
    allowLabel: ALLOW_LABEL,
    deniedTitle: "Camera access needed",
    deniedBody:
      "AnChat needs the camera to take photos and make video calls. Open Settings to turn it on.",
  },
  photosSave: {
    label: "Save to Photos",
    why: "Save a photo or video from a chat to your gallery. AnChat never reads your library.",
    allowLabel: ALLOW_LABEL,
    deniedTitle: "Can't save to Photos",
    deniedBody:
      "AnChat needs permission to add photos and videos to your gallery. Open Settings to turn it on, then try again.",
  },
  fullScreenIntent: {
    label: "Calls on the lock screen",
    why: "Show an incoming call over the lock screen.",
    allowLabel: OPEN_SYSTEM_PAGE_LABEL,
    deniedTitle: "Allow calls on the lock screen",
    deniedBody:
      "To ring and show incoming calls while your phone is locked, AnChat needs “Full-screen notifications”. Open settings and turn it on for AnChat.",
  },
  batteryOptimization: {
    label: "Battery optimisation",
    why: "Keep calls and messages arriving on time while the phone is idle.",
    allowLabel: OPEN_SYSTEM_PAGE_LABEL,
    deniedTitle: "Battery optimisation is on",
    deniedBody:
      "While your phone is idle, Android can delay incoming calls to save battery. Open settings and let AnChat run unrestricted.",
  },
};

export const OPEN_SETTINGS_LABEL = "Open Settings";
export const NOT_NOW_LABEL = "Not now";
