// Use `expo/config-plugins` (direct dep re-export), not standalone
// `@expo/config-plugins` — under pnpm the latter isn't resolvable from /plugins/
// when gradle's createExpoConfig loads this outside the expo-CLI resolver.
const { withMainActivity } = require("expo/config-plugins");

/**
 * Expo config plugin: keep chat content out of the Android recents /
 * task-switcher card. The iOS equivalent is the BlurView shield in
 * BiometricAuthGate — iOS captures its app-switcher snapshot on `inactive`,
 * AFTER the blur has painted, so a JS overlay works there. Android captures the
 * task snapshot natively before any JS runs, so it needs a native answer.
 *
 * `setRecentsScreenshotEnabled(false)` in MainActivity.onCreate tells the system
 * not to capture a task snapshot at all, so recents shows the window background
 * instead of app content. Verified on device (Android 16): recents card renders
 * empty.
 *
 * WHY NOT FLAG_SECURE: a transient FLAG_SECURE toggled in onPause/onStop was
 * tried and PROVEN INEFFECTIVE on device — dumpsys confirmed the flag was set
 * while backgrounded, yet recents still showed full content, and screencap could
 * capture that thumbnail (a plain cached bitmap, i.e. the snapshot was grabbed
 * BEFORE the async window-attribute change propagated). That race cannot be won
 * from a lifecycle callback. `setRecentsScreenshotEnabled` is read from the
 * ActivityRecord at snapshot time, so it has no such race — and it leaves in-app
 * screenshots (and the per-screen FLAG_SECURE protection for seed / keys /
 * protected chats) completely untouched.
 *
 * ── ACTIVE MEASUREMENT — READ BEFORE CHANGING THIS FILE ─────────────
 *
 * Users on 5.2.0 report a PURE BLACK, completely unresponsive screen in
 * the foreground on some Android 16 devices after switching apps, cleared only by
 * force-killing. Never reproduced in-house. Of everything 5.2.0 changed natively,
 * only this plugin can black a screen (allowBackup=false and the intent-filter
 * split cannot), and the app-lock overlays are excluded because the reporters
 * have no app lock enabled at all.
 *
 * Suspected mechanism: the system placeholder the platform paints for a task that
 * has no snapshot. If it can fail to be dismissed on some OEM builds, the user is
 * left staring at exactly the colour we chose — and unresponsive follows for
 * free, because it is a system window sitting above the app.
 *
 * So the task colour below is deliberately NOT black while this is measured. That
 * is the whole experiment: if the stranded screen follows our colour, the
 * mechanism is proven; if reporters still say black, this placeholder is
 * exonerated and the search moves elsewhere. The colour changes nothing about
 * WHETHER it strands — only about what a reporter can tell us.
 *
 *   • reports become GREY  → mechanism proven. The fix is then to stop entering
 *     the no-snapshot path at all: a PERMANENT FLAG_SECURE on the window (set
 *     once, never toggled, so none of the propagation race above). That costs
 *     in-app screenshots app-wide — a product decision, not this plugin's call.
 *   • reports stay BLACK   → the placeholder is exonerated, look elsewhere.
 *   • reports stop         → unexpected; re-read this comment before concluding.
 *
 * ── WHAT WAS MEASURED ON DEVICE GETTING HERE (do not re-derive it the hard way)
 *
 * 1. THE RECENTS CARD IS A CACHED BITMAP. Force-kill the app before every single
 *    check, or you are reading a thumbnail persisted from a previous build and
 *    drawing conclusions from a ghost. This cost us one wrong conclusion.
 *
 * 2. The card IGNORES `android:windowBackground`. Pinning it to a flat grey and
 *    rebuilding changed nothing: the card still came out WHITE in light mode and
 *    grey in dark, i.e. it followed Theme.AppCompat.DayNight's own default rather
 *    than our value. So TaskDescription is the ONLY proven lever on that surface.
 *
 * 3. With no TaskDescription at all the colour is whatever the ROM decides, and
 *    ROMs disagree — local testing ran on GrapheneOS while the reporters are on
 *    One UI. Leaving it unset would have had different users describing different
 *    colours, which is worse than useless for a measurement. Hence: set it
 *    explicitly, via the documented API, so every device reports the same thing.
 *
 * `android.backgroundColor` in app.config.js is ALSO held at the same grey, and
 * that part is UNPROVEN INSURANCE, not evidence: the stranded screen is a
 * WindowManager starting window, a different surface from the SystemUI recents
 * card, and it cannot be observed locally. If it happens to read the theme
 * instead of the task description, this covers it. Both are read from ONE source
 * — `config.android.backgroundColor` — so the two cannot drift apart.
 *
 * TO REVERT once the measurement is settled: set `android.backgroundColor` to "#000000".
 * Black is the correct permanent value (the app is black everywhere else) and
 * both surfaces pick it up from that single key. Nothing in this file needs to
 * change. (Note a styles.xml edit from THIS plugin would not survive prebuild:
 * expo runs mods in reverse registration order, so ours would run first and
 * expo's style mods then rewrite AppTheme and drop the item — verified on disk.)
 *
 * Lives as a config plugin (not a manual android/ edit) because android/ is
 * prebuild-managed (gitignored) — manual edits are wiped on the next prebuild.
 */
const MARKER = "setRecentsScreenshotEnabled";
const ANCHOR = "super.onCreate(null)";

/**
 * `#RRGGBB` → an opaque Kotlin ARGB int literal.
 *
 * Injected as a literal rather than `Color.parseColor(...)`: that overload is
 * deprecated from API 35, and a literal cannot fail at runtime on a malformed
 * string — this throws at prebuild instead, where a human is watching.
 */
const toArgbLiteral = hex => {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!match) {
    throw new Error(
      `[withRecentsPrivacy] android.backgroundColor must be "#RRGGBB", got ${JSON.stringify(hex)}`,
    );
  }
  return `0xFF${match[1].toUpperCase()}.toInt()`;
};

const injection = (cardColor, cardArgb) => `super.onCreate(null)
    // Suppress the recents task snapshot so the task-switcher card never
    // shows chat content. Read from the ActivityRecord at snapshot time — no
    // attribute-propagation race, and fully orthogonal to in-app screenshots / the
    // per-screen FLAG_SECURE protection.
    setRecentsScreenshotEnabled(false)
    // ...and paint that (snapshot-less) card ourselves. Measured: the card
    // ignores android:windowBackground and otherwise falls back to whatever the
    // ROM prefers, so this is the only lever that makes every device agree.
    // Sourced from android.backgroundColor in app.config.js — currently NOT
    // black, on purpose. Read the header first.
    setTaskDescription(
      android.app.ActivityManager.TaskDescription.Builder()
        .setBackgroundColor(${cardArgb})
        .build()
    )`;

const withRecentsPrivacy = config => {
  // Single source of truth for both surfaces (see header). Read here, at the top,
  // so a missing value fails the prebuild rather than silently shipping a card
  // whose colour is up to the ROM.
  const cardColor = config.android?.backgroundColor;
  if (!cardColor) {
    throw new Error(
      "[withRecentsPrivacy] android.backgroundColor is not set in app.config.js — " +
        "it is the source for both the task-description colour and windowBackground",
    );
  }
  // Parsed HERE, not inside the mod: a malformed value must fail while the config
  // is being read, not several seconds into a prebuild.
  const cardArgb = toArgbLiteral(cardColor);

  // Part 1 — MainActivity.onCreate
  config = withMainActivity(config, cfg => {
    if (cfg.modResults.language !== "kt") {
      throw new Error(
        `[withRecentsPrivacy] expected a Kotlin MainActivity, got ${cfg.modResults.language}`,
      );
    }
    const src = cfg.modResults.contents;
    // Idempotent — a prebuild without --clean must not stack the call.
    if (src.includes(MARKER)) return cfg;
    if (!src.includes(ANCHOR)) {
      throw new Error(
        "[withRecentsPrivacy] anchor `super.onCreate(null)` not found in MainActivity.kt",
      );
    }
    cfg.modResults.contents = src.replace(ANCHOR, injection(cardColor, cardArgb));
    console.log(
      `[withRecentsPrivacy] MainActivity.onCreate → setRecentsScreenshotEnabled(false) + task card ${cardColor}`,
    );
    return cfg;
  });

  return config;
};

module.exports = withRecentsPrivacy;
