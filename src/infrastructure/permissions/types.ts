/**
 * The permissions AnChat owns. One list, so the setup step, the
 * Settings screen and every action-time caller speak about the same set.
 */
export const PERMISSION_KINDS = [
  "notifications",
  "microphone",
  "camera",
  "photosSave",
  "fullScreenIntent",
  "batteryOptimization",
] as const;

export type PermissionKind = (typeof PERMISSION_KINDS)[number];

/**
 * Four facts, never one flag: "never asked" (the OS prompt is still unspent),
 * "refused" (only Settings can change it), "granted", and "this platform has no
 * such permission". A caller that cannot tell the first two apart would either
 * burn the one-time prompt or send the user to Settings for something never asked.
 */
export type PermissionStatus =
  | { state: "granted" }
  | { state: "denied"; canAskAgain: boolean }
  | { state: "undetermined" }
  | { state: "unavailable" };

export interface PermissionChange {
  kind: PermissionKind;
  status: PermissionStatus;
}

export type PermissionListener = (change: PermissionChange) => void;
