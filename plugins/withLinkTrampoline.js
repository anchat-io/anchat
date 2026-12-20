// `expo/config-plugins`, not `@expo/config-plugins`: see withAndroidLaunchMode.js.
const { withAndroidManifest } = require("expo/config-plugins");

/** The trampoline's class: modules/anchat-ntfy (LinkReceiveActivity.kt). */
const LINK_ACTIVITY = "expo.modules.anchatntfy.LinkReceiveActivity";
const MAIN_ACTIVITY = ".MainActivity";
const VIEW = "android.intent.action.VIEW";

/**
 * Expo config plugin: the Android link target.
 *
 * LinkReceiveActivity owns every VIEW intent filter of the app's own scheme and of
 * https (its link host), and MainActivity keeps none of them. WHY: a filter on
 * MainActivity let an app that opens a link without FLAG_ACTIVITY_NEW_TASK (a camera
 * reading a QR code) start MainActivity inside ITS task: a second MainActivity, two
 * React roots, two sync engines on one database, and a link the router could not
 * place. The trampoline has no UI; it holds the link in memory (PendingLink) and
 * brings the one MainActivity forward in AnChat's own task with the plain launcher
 * intent, so MainActivity's intent never carries a link.
 *
 * MOVED, not copied: Expo writes the scheme and `android.intentFilters` filters on
 * MainActivity at every prebuild, and this runs after it, taking them off. A filter
 * that also names another scheme (the development client's `exp+…`) is split: that
 * scheme stays on MainActivity, where the development launcher reads it.
 * `autoVerify` goes with the https filter (App Links verify per package).
 *
 * - `Theme.NoDisplay` + `noHistory` + `excludeFromRecents`: it finishes in onCreate
 *   and leaves no trace in the app switcher.
 * - `taskAffinity` of its own (`<package>.link`): never part of AnChat's task.
 * - `exported`: the app opening the link starts it.
 * Lives as a plugin because android/ is prebuild-managed.
 */
function schemesOf(config) {
  const own = Array.isArray(config.scheme) ? config.scheme : config.scheme ? [config.scheme] : [];
  return new Set([...own.map(s => String(s).toLowerCase()), "https"]);
}

const isView = filter => (filter.action ?? []).some(a => a.$?.["android:name"] === VIEW);
const schemeOf = data => data.$?.["android:scheme"]?.toLowerCase();

/** A filter's VIEW part for the trampoline and the part MainActivity keeps (either may be null). */
function split(filter, moving) {
  const data = filter.data ?? [];
  const schemes = data.map(schemeOf).filter(Boolean);
  if (!isView(filter) || !schemes.some(s => moving.has(s))) return { take: null, keep: filter };
  if (schemes.every(s => moving.has(s))) return { take: filter, keep: null };
  // Mixed: each scheme's entries go with their side; an entry naming no scheme (a host
  // or a path) qualifies the schemes of its filter, so both sides keep it.
  const shared = data.filter(d => !schemeOf(d));
  const with_ = pick => ({
    ...filter,
    data: [...data.filter(d => schemeOf(d) && pick(schemeOf(d))), ...shared],
  });
  return { take: with_(s => moving.has(s)), keep: with_(s => !moving.has(s)) };
}

function linkActivityOf(packageName, filters) {
  return {
    $: {
      "android:name": LINK_ACTIVITY,
      "android:exported": "true",
      "android:theme": "@android:style/Theme.NoDisplay",
      "android:excludeFromRecents": "true",
      "android:noHistory": "true",
      "android:taskAffinity": `${packageName}.link`,
    },
    "intent-filter": filters,
  };
}

const withLinkTrampoline = config => {
  return withAndroidManifest(config, cfg => {
    const packageName = cfg.android?.package;
    if (!packageName) throw new Error("[withLinkTrampoline] android.package is not set");
    const application = cfg.modResults.manifest.application?.[0];
    if (!application) throw new Error("[withLinkTrampoline] the manifest has no <application>");
    const main = (application.activity ?? []).find(a => a.$?.["android:name"] === MAIN_ACTIVITY);
    if (!main) throw new Error("[withLinkTrampoline] the manifest has no .MainActivity");
    const moving = schemesOf(cfg);
    // Idempotent: a re-run starts from the filters still on MainActivity plus the ones
    // the trampoline already holds, and rebuilds the entry.
    const previous = (application.activity ?? []).find(
      a => a.$?.["android:name"] === LINK_ACTIVITY,
    );
    const taken = [...(previous?.["intent-filter"] ?? [])];
    const kept = [];
    for (const filter of main["intent-filter"] ?? []) {
      const { take, keep } = split(filter, moving);
      if (take) taken.push(take);
      if (keep) kept.push(keep);
    }
    main["intent-filter"] = kept;
    // A prebuild that is not clean writes Expo's filters on MainActivity again: one copy each.
    const seen = new Set();
    const unique = taken.filter(f => {
      const key = JSON.stringify(f);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    application.activity = [
      ...(application.activity ?? []).filter(a => a.$?.["android:name"] !== LINK_ACTIVITY),
      linkActivityOf(packageName, unique),
    ];
    console.log(
      `[withLinkTrampoline] ${LINK_ACTIVITY} owns ${unique.length} link filter(s); MainActivity keeps none of the app's scheme or https`,
    );
    return cfg;
  });
};

module.exports = withLinkTrampoline;
module.exports.LINK_ACTIVITY = LINK_ACTIVITY;
