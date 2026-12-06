/**
 * The notification directory's shared-storage ids, in ONE
 * place.
 *
 * The app and the Notification Service Extension are two processes that read one
 * sealed file and one keychain item, so both must name the SAME App Group and the
 * SAME keychain access group. app.config.js feeds them to the app's entitlements
 * and Info.plist; plugins/withNotificationServiceExtension.js feeds them to the
 * extension's. Both call these functions, so the two cannot drift apart: a drift
 * is not an error anywhere, it is an extension that finds no file and shows the
 * placeholder for ever.
 *
 * modules/anchat-notify/FORMAT.md names the same ids for the Swift store.
 */

/** Info.plist keys the Swift store (NotificationDirectoryStore) reads in either process. */
const INFO_KEY_APP_GROUP = "AnchatNotifyAppGroup";
const INFO_KEY_KEYCHAIN_GROUP = "AnchatNotifyKeychainGroup";

/** `group.<bundle id>`: the App Group whose container holds the directory files. */
function notifyAppGroup(bundleId) {
  return `group.${bundleId}`;
}

/**
 * `$(AppIdentifierPrefix)<bundle id>.notify`: the keychain access group that holds
 * the directory keys. `$(AppIdentifierPrefix)` is the team id, substituted by
 * Xcode at build time.
 */
function notifyKeychainGroup(bundleId) {
  return `$(AppIdentifierPrefix)${bundleId}.notify`;
}

/** The Xcode target of the Notification Service Extension (plugins/withNotificationServiceExtension.js). */
const EXTENSION_TARGET_NAME = "NotificationService";

/** The extension's bundle id: the app's, then the target name. */
function extensionBundleId(appBundleId) {
  return `${appBundleId}.${EXTENSION_TARGET_NAME}`;
}

/**
 * The entitlements of the extension: the App Group and the keychain group of the
 * directory, and nothing else: native/ios-nse/NotificationService.entitlements
 * carries the same two values (tests/specs/notification-service-extension.test.ts).
 */
function extensionEntitlements(appBundleId) {
  return {
    "com.apple.security.application-groups": [notifyAppGroup(appBundleId)],
    "keychain-access-groups": [notifyKeychainGroup(appBundleId)],
  };
}

module.exports = {
  EXTENSION_TARGET_NAME,
  extensionBundleId,
  extensionEntitlements,
  INFO_KEY_APP_GROUP,
  INFO_KEY_KEYCHAIN_GROUP,
  notifyAppGroup,
  notifyKeychainGroup,
};
