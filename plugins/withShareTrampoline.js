// `expo/config-plugins`, not `@expo/config-plugins`: see withAndroidLaunchMode.js.
const { withAndroidManifest } = require("expo/config-plugins");
const {
  ANDROID_SEND_MIME_TYPES,
  ANDROID_SEND_MULTIPLE_MIME_TYPES,
} = require("./shareIntentConfig");

/** The trampoline's class: modules/anchat-ntfy (ShareReceiveActivity.kt). */
const SHARE_ACTIVITY = "expo.modules.anchatntfy.ShareReceiveActivity";

/**
 * Expo config plugin: the Android share target.
 *
 * ShareReceiveActivity owns the ACTION_SEND / ACTION_SEND_MULTIPLE intent filters,
 * and MainActivity has none. WHY: a filter on MainActivity makes the system start
 * the activity INSIDE THE SHARER'S TASK (the Gallery's), and `singleTop` only
 * reuses an instance that sits on top of the task it is started in, so a share
 * made while AnChat was running started a second MainActivity: two React roots,
 * two sync engines on one database. The trampoline has no UI;
 * it forwards the share to MainActivity in AnChat's own task, where the running
 * instance gets `onNewIntent` and a cold start gets a fresh one.
 *
 * - `Theme.NoDisplay` + `noHistory` + `excludeFromRecents`: it finishes in
 *   onCreate and leaves no trace in the app switcher.
 * - `taskAffinity` of its own (`<package>.share`): it is never part of AnChat's
 *   task, so the forward is a real task switch and not a push on top of MainActivity.
 * - `exported`: the sharing app starts it.
 *
 * The MIME lists are shareIntentConfig.js's: one source for the build and the spec.
 * Lives as a plugin because android/ is prebuild-managed.
 */
function intentFilter(action, mimeTypes) {
  return {
    action: [{ $: { "android:name": action } }],
    category: [{ $: { "android:name": "android.intent.category.DEFAULT" } }],
    data: mimeTypes.map(mimeType => ({ $: { "android:mimeType": mimeType } })),
  };
}

function shareActivityOf(packageName) {
  return {
    $: {
      "android:name": SHARE_ACTIVITY,
      "android:exported": "true",
      "android:theme": "@android:style/Theme.NoDisplay",
      "android:excludeFromRecents": "true",
      "android:noHistory": "true",
      "android:taskAffinity": `${packageName}.share`,
    },
    "intent-filter": [
      intentFilter("android.intent.action.SEND", ANDROID_SEND_MIME_TYPES),
      intentFilter("android.intent.action.SEND_MULTIPLE", ANDROID_SEND_MULTIPLE_MIME_TYPES),
    ],
  };
}

const withShareTrampoline = config => {
  return withAndroidManifest(config, cfg => {
    const packageName = cfg.android?.package;
    if (!packageName) throw new Error("[withShareTrampoline] android.package is not set");
    const application = cfg.modResults.manifest.application?.[0];
    if (!application) throw new Error("[withShareTrampoline] the manifest has no <application>");
    // Idempotent: a re-run replaces the entry instead of doubling its filters.
    const activities = (application.activity ?? []).filter(
      a => a.$?.["android:name"] !== SHARE_ACTIVITY,
    );
    activities.push(shareActivityOf(packageName));
    application.activity = activities;
    console.log(`[withShareTrampoline] ${SHARE_ACTIVITY} owns the share intent filters`);
    return cfg;
  });
};

module.exports = withShareTrampoline;
module.exports.SHARE_ACTIVITY = SHARE_ACTIVITY;
