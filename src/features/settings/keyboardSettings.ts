/**
 * Where the owner turns dictation off on iPhone, and how the app helps them get
 * there. iOS gives an app no way to hide the keyboard's microphone,
 * so the "Keyboard dictation" card says where the system switch is and opens
 * Settings.
 *
 * It opens Settings through the PUBLIC API (`Linking.openSettings`, iOS's
 * `openSettingsURLString`), which lands on AnChat's own page; the steps from
 * there are said before it opens. The private `App-Prefs:General&path=Keyboard`
 * URL it used was dropped: since iOS 18 Apple no longer
 * follows a Settings sub-path from an app — on the iPhone 13 (iOS 27) it landed
 * on Settings → Apps, a page that said nothing about dictation — and an
 * undocumented scheme is also an App Review risk.
 *
 * Pure of React Native: `Linking` is passed in, so the outcomes can be tested.
 */

import { beginAppExcursion } from "@/infrastructure/lifecycle/appExcursion";

/** Where the switch is, in words: what the card says, and the steps before Settings opens. */
export const KEYBOARD_SETTINGS_PATH = "Settings → General → Keyboard";

/** What the person does once Settings has opened on AnChat's page. */
export const KEYBOARD_SETTINGS_STEPS =
  "Settings opens on AnChat's page. Go back to the first page of Settings, then General → Keyboard, and switch off Enable Dictation.";

export interface SettingsOpener {
  openSettings(): Promise<void>;
}

/** Opens Settings on AnChat's page. A failure to open rejects; the caller says so. */
export async function openKeyboardSettings(linking: SettingsOpener): Promise<void> {
  beginAppExcursion("settings");
  await linking.openSettings();
}
