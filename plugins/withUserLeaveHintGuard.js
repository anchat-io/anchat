// Use `expo/config-plugins` (direct dep re-export), not standalone
// `@expo/config-plugins` — under pnpm the latter isn't resolvable from /plugins/
// when gradle's createExpoConfig loads this outside the expo-CLI resolver.
const { withMainActivity } = require("expo/config-plugins");

/**
 * Expo config plugin: MainActivity.onUserLeaveHint is forwarded to React
 * only when a React delegate exists.
 *
 * The crash (Pixel 10, Android 16, right after `adb install -r`): the system
 * restores the app's tasks (CorePackageUpdate), the process starts, and
 *
 *   NullPointerException at Objects.requireNonNull
 *     ReactActivityDelegate.onUserLeaveHint(ReactActivityDelegate.java:191)
 *     ReactActivity.onUserLeaveHint(ReactActivity.java:139)
 *
 * Cause, read from the sources: the stack has NO ReactActivityDelegateWrapper frame,
 * so `ReactActivity.mDelegate` is a bare ReactActivityDelegate. That is what the
 * dev launcher (expo-dev-client, debug builds only) puts there: in launcher mode
 * `DevLauncherReactActivityRedirectDelegate`, and once it hands the activity to
 * another app `DevLauncherReactActivityNOPDelegate` (`invalidateActivity`). Both
 * override onCreate/onResume/onPause/onDestroy/onNewIntent/... to nothing and never
 * create a ReactDelegate, but NOT onUserLeaveHint, which does
 * `Objects.requireNonNull(mReactDelegate)`. The redirecting MainActivity starts the
 * launcher activity, pauses, the system calls onUserLeaveHint: NPE. A release build
 * has no dev launcher; its delegate is Expo's wrapper, which waits for the app to
 * load before it forwards the hint (ReactActivityDelegateWrapper.onUserLeaveHint).
 *
 * What the skipped call does: React's onUserLeaveHint only tells the loaded React
 * context's ActivityEventListeners (ReactContext.onUserLeaveHint). With no
 * ReactDelegate there is no React app, so nobody is told and nothing is lost.
 * `getReactDelegate()` is the readiness fact: null for the NOP/redirect delegates,
 * and for the wrapper until its onCreate has set it.
 *
 * Lives as a config plugin because android/ is prebuild-managed (gitignored).
 */
const MARKER = "AnChat leave-hint guard";
const ANCHOR = "  override fun getMainComponentName()";

const method = `  // AnChat leave-hint guard: forwarded to React only when a React delegate exists. The dev
  // launcher's redirect/NOP delegate has none and React's own onUserLeaveHint
  // dereferences it (NPE after an app update restored the task). See
  // plugins/withUserLeaveHintGuard.js.
  override fun onUserLeaveHint() {
    if (reactDelegate == null) {
      android.util.Log.i(
        "MainActivity",
        "onUserLeaveHint not forwarded: no React delegate (dev launcher redirect or app not loaded yet)"
      )
      return
    }
    super.onUserLeaveHint()
  }

`;

const withUserLeaveHintGuard = config =>
  withMainActivity(config, cfg => {
    if (cfg.modResults.language !== "kt") {
      throw new Error(
        `[withUserLeaveHintGuard] expected a Kotlin MainActivity, got ${cfg.modResults.language}`,
      );
    }
    const src = cfg.modResults.contents;
    // Idempotent — a prebuild without --clean must not stack the override.
    if (src.includes(MARKER)) return cfg;
    if (!src.includes(ANCHOR)) {
      throw new Error(
        "[withUserLeaveHintGuard] anchor `override fun getMainComponentName()` not found in MainActivity.kt",
      );
    }
    cfg.modResults.contents = src.replace(ANCHOR, method + ANCHOR);
    console.log("[withUserLeaveHintGuard] MainActivity.onUserLeaveHint guarded");
    return cfg;
  });

module.exports = withUserLeaveHintGuard;
