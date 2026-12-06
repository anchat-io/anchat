/**
 * The options of the `expo-share-intent` config plugin, in ONE
 * place that app.config.js reads for the build and a spec reads for both variants.
 *
 * The app as a target of the system share sheet:
 *   iOS     a Share Extension target (`ShareExtension`, bundle id
 *           `<app bundle id>.share-extension`). It runs in its own process, copies
 *           the shared files (a file copy, never into memory) into an App Group
 *           container and opens the app, which reads them there. A shared link or
 *           text is handed over as it is.
 *   Android a no-UI trampoline activity (`ShareReceiveActivity`, added by
 *           plugins/withShareTrampoline.js) owns the ACTION_SEND and
 *           ACTION_SEND_MULTIPLE intent filters and forwards each share into the
 *           app's own task. MainActivity has none: a
 *           filter on MainActivity started a SECOND MainActivity inside the
 *           sharer's task, a second React root and a second sync engine on one
 *           database. The expo-share-intent plugin's own Android half is therefore
 *           disabled (`disableAndroid`); its runtime still reads the share from
 *           MainActivity's launch intent and `onNewIntent`, which is where the
 *           trampoline delivers it.
 *
 * THE APP GROUP is the notification directory's, `notifyAppGroup(bundleId)` of
 * plugins/notifyIds.js, and no other: the app already holds it (entitlements,
 * Info.plist) for the Notification Service Extension, and a second group would
 * be a second capability to provision and a second string to keep equal. The
 * plugin would otherwise derive `group.<bundle id>` on its own; naming it here
 * keeps the one source (the two agree today, and would not the day either side
 * changed). The plugin also writes `com.apple.security.application-groups` on the
 * app's entitlements: since 8.x it PREPENDS its group to the list app.config.js
 * sets, which named the same group twice; plugins/withNotificationServiceExtension.js
 * (whose mod runs after it) leaves exactly this group, once, and refuses any other.
 *
 * WHAT IS OFFERED. Photos, videos and files, and a link or plain text: the
 * share sheet lists AnChat for them. A link or text is put
 * in the composer of the chat the person picks and never sent on its own. The
 * count is the most a message holds (wireSizes.json): the OS does not offer
 * AnChat for a bigger selection of files. Fewer is applied by the composer, which
 * alone knows how many are already in it.
 */

const wireSizes = require("../src/data/crypto/v2/wireSizes.json");
const { notifyAppGroup } = require("./notifyIds");

/** The most a message holds: the share sheet's own ceiling on iOS. */
const MAX_SHARED_ITEMS = wireSizes.messageMaxAttachments;

/** Android: what the trampoline accepts from ACTION_SEND (files, and text or a link). */
const ANDROID_SEND_MIME_TYPES = ["image/*", "video/*", "*/*", "text/plain"];

/** Android: what it accepts from ACTION_SEND_MULTIPLE (files only: text is one string). */
const ANDROID_SEND_MULTIPLE_MIME_TYPES = ["image/*", "video/*", "*/*"];

/** @param {string} bundleId the variant's iOS bundle id (`variant.id`) */
function shareIntentPluginProps(bundleId) {
  return {
    iosAppGroupIdentifier: notifyAppGroup(bundleId),
    iosActivationRules: {
      NSExtensionActivationSupportsImageWithMaxCount: MAX_SHARED_ITEMS,
      NSExtensionActivationSupportsMovieWithMaxCount: MAX_SHARED_ITEMS,
      NSExtensionActivationSupportsFileWithMaxCount: MAX_SHARED_ITEMS,
      // One link (Safari's Share, a page's URL) and text; the module's extension
      // hands both over, and the app puts them in a composer, never sends them.
      NSExtensionActivationSupportsWebURLWithMaxCount: 1,
      NSExtensionActivationSupportsText: true,
    },
    // The extension's sheet is shown while it copies the files and opens the app
    // (as 5.1.1 did). 8.x hides it by default: the copy then starts in viewDidLoad
    // behind a clear view, and a large video copies with nothing on screen.
    iosHideView: false,
    // The Android half is plugins/withShareTrampoline.js, not this plugin's own:
    // its filters sit on MainActivity, which is what started a second instance.
    disableAndroid: true,
  };
}

module.exports = {
  MAX_SHARED_ITEMS,
  ANDROID_SEND_MIME_TYPES,
  ANDROID_SEND_MULTIPLE_MIME_TYPES,
  shareIntentPluginProps,
};
