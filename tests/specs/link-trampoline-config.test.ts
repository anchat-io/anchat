/**
 * The Android link target: `plugins/withLinkTrampoline.js` moves every VIEW filter of
 * the app's scheme and of https off MainActivity onto `LinkReceiveActivity`, which
 * holds the link in memory (`PendingLink`) and brings the one MainActivity forward.
 * A filter left on MainActivity let a camera start a second MainActivity in its own
 * task: two React roots and a link the router could not place.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const withLinkTrampoline = require(join(ROOT, "plugins", "withLinkTrampoline.js"));
const { LINK_ACTIVITY } = withLinkTrampoline;

const view = (data: Array<Record<string, string>>, autoVerify?: boolean) => ({
  ...(autoVerify ? { $: { "android:autoVerify": "true" } } : {}),
  action: [{ $: { "android:name": "android.intent.action.VIEW" } }],
  category: [
    { $: { "android:name": "android.intent.category.DEFAULT" } },
    { $: { "android:name": "android.intent.category.BROWSABLE" } },
  ],
  data: data.map(d => ({ $: d })),
});
const launcher = {
  action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
  category: [{ $: { "android:name": "android.intent.category.LAUNCHER" } }],
};

/** A manifest as Expo's prebuild leaves it for the development variant. */
function prebuilt() {
  return {
    manifest: {
      application: [
        {
          activity: [
            {
              $: { "android:name": ".MainActivity", "android:launchMode": "singleTop" },
              "intent-filter": [
                launcher,
                // Expo's scheme filter: the app's scheme beside the dev client's.
                view([{ "android:scheme": "anchat-dev" }, { "android:scheme": "exp+anchat" }]),
                view([{ "android:scheme": "https", "android:host": "links.example.test" }], true),
                view([{ "android:scheme": "anchat-dev", "android:host": "g" }]),
                view([{ "android:scheme": "anchat-dev", "android:host": "friend" }]),
              ],
            },
          ],
        },
      ],
    },
  };
}

async function run(manifest: unknown) {
  // The plugin's own mod, applied as Expo applies it.
  const config = withLinkTrampoline({
    name: "AnChat",
    slug: "anchat",
    scheme: "anchat-dev",
    android: { package: "com.example.app.dev" },
  });
  const mod = config.mods.android.manifest;
  const out = await mod({ ...config, modResults: manifest, modRequest: { platform: "android" } });
  const activities = out.modResults.manifest.application[0].activity as any[];
  return {
    main: activities.find(a => a.$["android:name"] === ".MainActivity"),
    link: activities.find(a => a.$["android:name"] === LINK_ACTIVITY),
    all: activities,
  };
}

const schemes = (filters: any[]) =>
  filters.flatMap(f => (f.data ?? []).map((d: any) => d.$["android:scheme"])).sort();

describe("the Android link target", () => {
  it("MainActivity keeps no link filter of the app's scheme or https, only its launcher and the dev client", async () => {
    const { main } = await run(prebuilt());
    // MUTATION: copy instead of move — a camera starts a second MainActivity again.
    expect(schemes(main["intent-filter"])).toEqual(["exp+anchat"]);
    expect(main["intent-filter"][0]).toEqual(launcher);
    expect(main.$["android:launchMode"]).toBe("singleTop");
  });

  it("the trampoline holds every link filter, the https one still verified, and runs as no UI of its own task", async () => {
    const { link } = await run(prebuilt());
    expect(schemes(link["intent-filter"])).toEqual([
      "anchat-dev",
      "anchat-dev",
      "anchat-dev",
      "https",
    ]);
    const https = link["intent-filter"].find((f: any) => f.data[0].$["android:scheme"] === "https");
    expect(https.$["android:autoVerify"]).toBe("true");
    expect(link.$).toEqual({
      "android:name": LINK_ACTIVITY,
      "android:exported": "true",
      "android:theme": "@android:style/Theme.NoDisplay",
      "android:excludeFromRecents": "true",
      "android:noHistory": "true",
      "android:taskAffinity": "com.example.app.dev.link",
    });
  });

  it("a second run doubles nothing", async () => {
    const once = await run(prebuilt());
    const twice = await run({ manifest: { application: [{ activity: once.all }] } });
    expect(twice.all.filter(a => a.$["android:name"] === LINK_ACTIVITY)).toHaveLength(1);
    expect(schemes(twice.link["intent-filter"])).toEqual(schemes(once.link["intent-filter"]));
    expect(twice.main["intent-filter"]).toEqual(once.main["intent-filter"]);
  });

  it("is registered in the app config", () => {
    expect(read("app.config.js")).toContain('"./plugins/withLinkTrampoline"');
  });
});

describe("the trampoline and its slot (native source)", () => {
  const dir = [
    "modules",
    "anchat-ntfy",
    "android",
    "src",
    "main",
    "java",
    "expo",
    "modules",
    "anchatntfy",
  ];
  const activity = read(...dir, "LinkReceiveActivity.kt");
  const slot = read(...dir, "PendingLink.kt");

  it("forwards the plain launcher intent: nothing of the caller's, so a link never becomes MainActivity's intent", () => {
    // MUTATION: `Intent(intent)` forwarded — the link is in the activity's intent again,
    // and a process restored later delivers it a second time.
    expect(activity).toMatch(/startActivity\(it\)/);
    expect(activity).toMatch(/AppLaunch\.mainActivityIntent\(this\)/);
    expect(activity).not.toMatch(
      /Intent\(intent\)|putExtras?\(|setData\(|\.data = |forwardedShare/,
    );
    expect(activity).toMatch(/finally \{\s*finish\(\)/);
  });

  it("the slot is process memory only, one link, taken once", () => {
    // MUTATION: persisted — a link outlives a logout or a duress wipe on disk.
    expect(slot.match(/^import .*$/gm)).toEqual(["import android.os.SystemClock"]);
    expect(slot).not.toMatch(/getSharedPreferences\(|java\.io|openFileOutput|DataStore/);
    expect(slot).toMatch(/url = null/);
  });
});
