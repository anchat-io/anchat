import type { PermissionKind } from "@/infrastructure/permissions";

/** The words of the "Set up your phone" step, in the app's voice. */
export const SETUP_TITLE = "Set up your phone";
export const SETUP_INTRO =
  "AnChat asks for these now, with the reason, so nothing interrupts you later. You can skip any of them and be asked when it is needed.";
export const SETUP_CONTINUE_LABEL = "Continue";
export const SETUP_NOT_NOW_LABEL = "Not now";
/**
 * What a skipped card promises. Only the permissions an action asks for at the
 * moment it needs them can say so; the others have no such action, so they point
 * to Settings → Permissions.
 */
const ASKED_AT_THE_ACTION: ReadonlySet<PermissionKind> = new Set([
  "microphone",
  "camera",
  "photosSave",
]);
const SETUP_ASKED_LATER_NOTE = "You'll be asked when you first need it.";
const SETUP_TURN_ON_LATER_NOTE = "You can turn it on later in Settings → Permissions.";

export function skippedNoteFor(kind: PermissionKind): string {
  return ASKED_AT_THE_ACTION.has(kind) ? SETUP_ASKED_LATER_NOTE : SETUP_TURN_ON_LATER_NOTE;
}
export const SETUP_ALLOWED_NOTE = "Allowed";
export const SETUP_DENIED_NOTE = "Turned off. AnChat will point you to Settings when it is needed.";

export const APP_LOCK_CARD = {
  label: "Protect AnChat with App Lock",
  why: "Ask for a PIN or biometric before AnChat opens. It protects opening the app, not the encryption, which is always on.",
  setUpLabel: "Set up App Lock",
  onNote: "App Lock is on",
} as const;
