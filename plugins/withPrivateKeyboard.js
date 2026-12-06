/**
 * Expo config plugin: the native half of "the keyboard learns
 * nothing from what is typed in AnChat". The JS half is src/ui/PrivateTextInput.
 *
 * iOS — AppDelegate.swift gets `application(_:shouldAllowExtensionPointIdentifier:)`
 * answering false for `.keyboard`. A third-party keyboard is refused in every
 * field of the app and iOS shows the system keyboard instead: we cannot know what
 * another vendor's keyboard stores, learns or syncs of what is typed. (Secure
 * fields already refuse them; this extends that to every field.) It is the one
 * documented per-app switch; ExpoAppDelegate does not implement the method, so it
 * is added, not overridden. UNCONDITIONAL: the "Keyboard
 * suggestions" setting does not touch it, on or off, because another vendor's
 * keyboard can send what is typed to its maker; that is not a choice. A spec
 * holds that the injected method reads no setting.
 *
 * Android — MainApplication puts PrivateTextInputPackage (modules/anchat-private-keyboard)
 * at index 0 of its package list. The bridgeless ReactInstance resolves a view
 * manager by asking the on-demand packages in order and keeping the first answer,
 * and PackageList puts MainReactPackage (React Native's own TextInput) first. At
 * index 0 every "AndroidTextInput" is a PrivateEditText, which sets
 * IME_FLAG_NO_PERSONALIZED_LEARNING (unless "Keyboard suggestions" is on and the
 * field is not one that must never learn; and, unless dictation is allowed, the
 * no-microphone private IME options) on every keyboard connection. A build without
 * it is caught at the first focus: PrivateTextInput throws when the focused
 * field is not a PrivateEditText.
 *
 * Both edits are anchored on the Expo SDK 54-57 templates (the same lines,
 * checked on a 57 prebuild) and throw when an anchor is missing, so a template
 * change fails the prebuild instead of shipping a
 * build that quietly lacks them. Each is guarded by a marker, so a second run is
 * a no-op.
 */

/** @typedef {import("@expo/config-plugins").ConfigPlugin} ConfigPlugin */
// `expo/config-plugins` (re-export from the direct `expo` dep), not the
// standalone `@expo/config-plugins`: under pnpm the latter is not resolvable
// from /plugins/ when gradle's createExpoConfig loads this outside the expo CLI.
const { withAppDelegate, withMainApplication } = require("expo/config-plugins");

const KEYBOARD_METHOD_MARKER = "shouldAllowExtensionPointIdentifier";
const KEYBOARD_METHOD = `
  // MARK: - Keyboard privacy (plugins/withPrivateKeyboard.js)

  // Third-party keyboards are refused in AnChat: what they store, learn or sync
  // of what is typed here cannot be known. iOS shows the system keyboard in
  // every field instead. Answering false for \`.keyboard\` is Apple's documented
  // per-app switch (UIApplicationDelegate); nothing else turns them off. It
  // does not depend on the Keyboard suggestions setting.
  @objc public func application(
    _ application: UIApplication,
    shouldAllowExtensionPointIdentifier extensionPointIdentifier: UIApplication.ExtensionPointIdentifier
  ) -> Bool {
    return extensionPointIdentifier != .keyboard
  }
`;

const PACKAGES_ANCHOR = "PackageList(this).packages.apply {";
const PACKAGE_MARKER = "PrivateTextInputPackage()";
const PACKAGE_INJECTION = `PackageList(this).packages.apply {
              // FIRST, so that "AndroidTextInput" resolves to the
              // private text input before React Native's own (plugins/withPrivateKeyboard.js).
              add(0, expo.modules.anchatprivatekeyboard.PrivateTextInputPackage())`;

/**
 * Adds the keyboard method to the AppDelegate class, before its closing brace:
 * the last `}` before `class ReactNativeDelegate`, the next top-level class in
 * the Expo template.
 *
 * @param {string} contents AppDelegate.swift
 * @returns {string}
 */
function addKeyboardRefusal(contents) {
  if (contents.includes(KEYBOARD_METHOD_MARKER)) return contents;
  const nextClass = contents.indexOf("class ReactNativeDelegate:");
  if (nextClass === -1) {
    throw new Error(
      "[withPrivateKeyboard] anchor not found: 'class ReactNativeDelegate' — Expo template changed?",
    );
  }
  if (!contents.includes("class AppDelegate: ExpoAppDelegate")) {
    throw new Error(
      "[withPrivateKeyboard] anchor not found: 'class AppDelegate: ExpoAppDelegate' — Expo template changed?",
    );
  }
  const closingBrace = contents.slice(0, nextClass).lastIndexOf("}");
  if (closingBrace === -1) {
    throw new Error("[withPrivateKeyboard] cannot locate the AppDelegate class's closing brace");
  }
  return contents.slice(0, closingBrace) + KEYBOARD_METHOD + contents.slice(closingBrace);
}

/**
 * Puts PrivateTextInputPackage first in MainApplication's package list.
 *
 * @param {string} contents MainApplication.kt
 * @returns {string}
 */
function addPrivateTextInputPackage(contents) {
  if (contents.includes(PACKAGE_MARKER)) return contents;
  if (!contents.includes(PACKAGES_ANCHOR)) {
    throw new Error(
      `[withPrivateKeyboard] anchor not found: '${PACKAGES_ANCHOR}' — Expo template changed?`,
    );
  }
  return contents.replace(PACKAGES_ANCHOR, PACKAGE_INJECTION);
}

/** @type {ConfigPlugin} */
const withPrivateKeyboard = config => {
  config = withAppDelegate(config, mod => {
    if (mod.modResults.language !== "swift") {
      throw new Error(
        `[withPrivateKeyboard] AppDelegate is ${mod.modResults.language}, expected swift`,
      );
    }
    mod.modResults.contents = addKeyboardRefusal(mod.modResults.contents);
    return mod;
  });
  config = withMainApplication(config, mod => {
    if (mod.modResults.language !== "kt") {
      throw new Error(
        `[withPrivateKeyboard] MainApplication is ${mod.modResults.language}, expected kt`,
      );
    }
    mod.modResults.contents = addPrivateTextInputPackage(mod.modResults.contents);
    return mod;
  });
  return config;
};

module.exports = withPrivateKeyboard;
module.exports.addKeyboardRefusal = addKeyboardRefusal;
module.exports.addPrivateTextInputPackage = addPrivateTextInputPackage;
