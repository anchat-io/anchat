// Use `expo/config-plugins` (direct dep re-export), not standalone
// `@expo/config-plugins` — under pnpm the latter isn't resolvable from /plugins/
// when gradle's createExpoConfig loads this outside the expo-CLI resolver.
const { withAndroidManifest } = require("expo/config-plugins");

/**
 * Expo config plugin: set MainActivity android:launchMode to "singleTop".
 *
 * WHY: Expo's prebuild defaults MainActivity to launchMode="singleTask". Under
 * the New Architecture, expo-image-picker v17 (and other expo modules that
 * migrated to AndroidX `registerForActivityResult`) throw
 *   java.lang.IllegalStateException: Attempting to launch an unregistered
 *   ActivityResultLauncher ... You must ensure the ActivityResultLauncher is
 *   registered before calling launch()
 * when the picker is opened, because `singleTask` task-reuse can invalidate the
 * launcher registration that AndroidX ties to the Activity instance. This broke
 * avatar/photo selection on the Create Account screen (AvatarForm) and every
 * other image/document picker call site.
 *
 * "singleTop" fixes it. For a single-Activity React Native app it is deep-link
 * equivalent to "singleTask" ONLY WHEN every start of MainActivity is made into
 * AnChat's own task with NEW_TASK | CLEAR_TOP | SINGLE_TOP (AppLaunch in
 * modules/anchat-ntfy): then onNewIntent fires on the one instance. singleTop
 * does NOT give "only ever one instance" by itself: an intent filter on
 * MainActivity lets another app start it inside ITS task (an ACTION_SEND from the
 * Gallery did on a phone: a second React root). So MainActivity carries no
 * intent filter that another app's task can use for that: shares arrive through
 * the trampoline (plugins/withShareTrampoline.js), which forwards them with the
 * flags above. (The VIEW filters of the app links and the custom scheme remain on
 * MainActivity; they are not what this fixes.)
 *
 * Lives as a config plugin (not a manual AndroidManifest edit) because android/
 * is prebuild-managed (gitignored) — a manual edit would be reverted on the next
 * `expo prebuild`.
 *
 * ALSO sets MainActivity android:supportsPictureInPicture="true" and ensures
 * android:configChanges carries the resize-related flags. WHY: active-call PiP
 * (CallManager.setPipEnabled → AnchatNtfy.setPipEnabled →
 * PictureInPictureParams.setAutoEnterEnabled) shrinks THIS Activity into a
 * floating window. Without supportsPictureInPicture the system refuses to enter
 * PiP; without screenSize|smallestScreenSize|screenLayout|orientation in
 * configChanges the PiP resize would recreate the Activity (a fresh React root
 * mid-call — the exact duplicate-root class we fixed for notifications). Same
 * single-place rationale: android/ is prebuild-managed.
 *
 * And REMOVES android:showWhenLocked / android:turnScreenOn from MainActivity
 * (security). They were added for the GrapheneOS-locked regression: on a
 * COLD + LOCKED device the call's full-screen intent launched MainActivity with no
 * runtime able to grant it the keyguard yet (JS's setShowWhenLocked(true) was
 * "parked for next resume", and behind the keyguard it never resumed). But a
 * manifest grant puts EVERY start of the exported MainActivity over the keyguard,
 * any other app's included, until JS demoted it. The grant is now native and
 * given before the first resume: MainActivity's own lifecycle listener
 * (modules/anchat-ntfy AnchatNtfyPackage → KeyguardCallGrant) grants in onCreate /
 * onNewIntent only an intent carrying a live per-launch nonce the call trampoline
 * minted (CallLaunch), and demotes in onCreate / onNewIntent / onResume whenever
 * no grant holds. setShowWhenLocked / setTurnScreenOn in onCreate are the
 * documented runtime equivalent of the manifest attributes. Deleted here, never
 * merely left out: a prebuild without --clean keeps an existing manifest's
 * attributes.
 */
const PIP_CONFIG_CHANGES = ["screenSize", "smallestScreenSize", "screenLayout", "orientation"];

const withAndroidLaunchMode = (config, launchMode = "singleTop") => {
  return withAndroidManifest(config, cfg => {
    const application = cfg.modResults.manifest.application?.[0];
    const mainActivity = application?.activity?.find(
      a => a.$?.["android:name"] === ".MainActivity",
    );
    if (mainActivity) {
      mainActivity.$["android:launchMode"] = launchMode;
      mainActivity.$["android:supportsPictureInPicture"] = "true";
      // Never over the keyguard by declaration: only a call's launch, natively
      // (KeyguardCallGrant). Removed if an earlier prebuild wrote them.
      delete mainActivity.$["android:showWhenLocked"];
      delete mainActivity.$["android:turnScreenOn"];
      // Merge the PiP-required flags into the existing configChanges (don't
      // clobber the ones prebuild already set — keyboard, uiMode, etc.).
      const existing = (mainActivity.$["android:configChanges"] ?? "")
        .split("|")
        .map(s => s.trim())
        .filter(Boolean);
      for (const flag of PIP_CONFIG_CHANGES) {
        if (!existing.includes(flag)) existing.push(flag);
      }
      mainActivity.$["android:configChanges"] = existing.join("|");
      console.log(
        `[withAndroidLaunchMode] MainActivity launchMode → ${launchMode}, ` +
          `supportsPictureInPicture=true, showWhenLocked/turnScreenOn absent, ` +
          `configChanges=${mainActivity.$["android:configChanges"]}`,
      );
    } else {
      // A missing activity is a build without singleTop or PiP: fail the
      // prebuild, never a warning in its log.
      throw new Error("[withAndroidLaunchMode] .MainActivity not found in AndroidManifest");
    }
    return cfg;
  });
};

module.exports = withAndroidLaunchMode;
