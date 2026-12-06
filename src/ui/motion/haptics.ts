/**
 * Haptics by role.
 *
 * A screen names WHAT happened (a selection, a confirmed send, a refusal), never
 * which motor pattern plays. The press primitive fires its role on COMMIT (the
 * press was accepted, `onPress`), never on press-in, so a touch that turns into
 * a scroll never buzzes.
 *
 * Android goes through the View's haptic feedback (`performAndroidHapticsAsync`),
 * not the vibrator (`impactAsync` and friends drive `Vibrator` there), so it
 * follows the phone's own touch-feedback setting and needs no VIBRATE
 * permission. Every constant below exists from API 34 (`Segment_Tick` is the
 * newest, API 34; `Confirm` / `Reject` API 30), and the app's minSdk is 34
 * (app.config.js): expo-haptics 57 reads them by reflection and throws
 * `HapticsNotSupportedException` for one the OS lacks, which cannot happen here.
 */
import * as Haptics from "expo-haptics";
import { Platform } from "react-native";
import { logger } from "@/infrastructure/logger";

export type HapticRole = "selection" | "light" | "success" | "warning" | "error" | "none";

/** Android: the View haptic constant each role plays. */
export const ANDROID_HAPTIC: Record<Exclude<HapticRole, "none">, Haptics.AndroidHaptics> = {
  selection: Haptics.AndroidHaptics.Segment_Tick,
  light: Haptics.AndroidHaptics.Virtual_Key,
  success: Haptics.AndroidHaptics.Confirm,
  warning: Haptics.AndroidHaptics.Reject,
  error: Haptics.AndroidHaptics.Reject,
};

function playIos(role: Exclude<HapticRole, "none">): Promise<void> {
  switch (role) {
    case "selection":
      return Haptics.selectionAsync();
    case "light":
      return Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    case "success":
      return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    case "warning":
      return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    case "error":
      return Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
  }
}

/**
 * Plays a role. Call it when the action COMMITS. A haptic that fails is said by
 * name in the log and changes nothing else: the action it accompanies has
 * already happened.
 */
export function fireHaptic(role: HapticRole): void {
  if (role === "none") return;
  const played =
    Platform.OS === "android"
      ? Haptics.performAndroidHapticsAsync(ANDROID_HAPTIC[role])
      : playIos(role);
  played.catch((error: unknown) => {
    logger.warn("haptics.failed", {
      role,
      platform: Platform.OS,
      error: error instanceof Error ? error.message : String(error),
    });
  });
}
