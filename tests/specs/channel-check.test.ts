/**
 * The rules `scripts/channel-check.mjs` judges a produced bundle and a built app
 * by (scripts/channel-scan.cjs), and the facts
 * they rest on: each sentinel lives in its channel's code and nowhere else, and
 * the check runs before every build and in `pnpm verify`.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the scan is CommonJS, as the script loads it
const scan = require("../../scripts/channel-scan.cjs") as {
  SENTINEL: Record<"cryptoPay" | "storeBilling" | "appstore" | "play", string>;
  judge(
    channel: string,
    files: { name: string; bytes: Buffer }[],
    opts?: { native?: boolean },
  ): { kind: "missing" | "forbidden"; needle: string; files?: string[] }[];
};
const { SENTINEL, judge } = scan;

const file = (name: string, text: string, enc: BufferEncoding = "utf8") => ({
  name,
  bytes: Buffer.from(text, enc),
});
const needles = (f: ReturnType<typeof judge>) => f.map(x => `${x.kind}:${x.needle}`);

describe("what each channel's bundle may and must hold", () => {
  const appstoreBundle = `x;"${SENTINEL.appstore} ${SENTINEL.storeBilling}";store.begin;`;
  const playBundle = `x;"${SENTINEL.play} ${SENTINEL.storeBilling}";store.claim;`;
  const directBundle = `x;"${SENTINEL.cryptoPay}";subscription.crypto-quote;`;
  const RETIRED_HOST = ["premium", "anchat", "io"].join(".");
  const retired = `https://${RETIRED_HOST}/upgrade;subscription.bridge-token;`;

  it("passes each channel's own bundle", () => {
    expect(judge("appstore", [file("a.js", appstoreBundle)])).toEqual([]);
    expect(judge("play", [file("p.js", playBundle)])).toEqual([]);
    expect(judge("direct", [file("d.js", directBundle)])).toEqual([]);
  });

  it("refuses the APK's payment code in a store bundle", () => {
    // MUTATION: the crypto sentinel or the checkout site allowed in a store build.
    for (const store of ["appstore", "play"]) {
      const own = store === "appstore" ? appstoreBundle : playBundle;
      const findings = judge(store, [file("b.js", own + directBundle)]);
      expect(needles(findings)).toEqual(
        expect.arrayContaining([
          `forbidden:${SENTINEL.cryptoPay}`,
          "forbidden:subscription.crypto-quote",
        ]),
      );
    }
  });

  it("refuses the closed website checkout in every build, the APK's included", () => {
    // MUTATION: the retired names left in DIRECT_ONLY - the APK opens a closed site again.
    const bundles = {
      appstore: `x;"${SENTINEL.appstore} ${SENTINEL.storeBilling}";`,
      play: `x;"${SENTINEL.play} ${SENTINEL.storeBilling}";`,
      direct: `x;"${SENTINEL.cryptoPay}";`,
    };
    for (const [channel, own] of Object.entries(bundles)) {
      expect([channel, needles(judge(channel, [file("b.js", own + retired)]))]).toEqual([
        channel,
        [`forbidden:${RETIRED_HOST}`, "forbidden:subscription.bridge-token"],
      ]);
    }
  });

  it("refuses the store billing code in the APK's bundle", () => {
    const findings = judge("direct", [file("d.js", directBundle + playBundle + "ExpoIap")]);
    // MUTATION: STORE_ONLY dropped from the APK's rules.
    expect(needles(findings)).toEqual(
      expect.arrayContaining([
        `forbidden:${SENTINEL.storeBilling}`,
        `forbidden:${SENTINEL.play}`,
        "forbidden:store.claim",
        "forbidden:ExpoIap",
      ]),
    );
  });

  it("refuses one store's code in the other's", () => {
    expect(needles(judge("play", [file("p.js", playBundle + SENTINEL.appstore)]))).toEqual([
      `forbidden:${SENTINEL.appstore}`,
    ]);
    expect(needles(judge("appstore", [file("a.js", appstoreBundle + SENTINEL.play)]))).toEqual([
      `forbidden:${SENTINEL.play}`,
    ]);
  });

  it("cannot pass vacuously: a bundle without its own sentinel is a finding", () => {
    // MUTATION: `required` ignored - an empty or wrong export passes.
    expect(needles(judge("direct", [file("empty.js", "")]))).toEqual([
      `missing:${SENTINEL.cryptoPay}`,
    ]);
    expect(needles(judge("appstore", [file("d.js", directBundle)]))).toEqual(
      expect.arrayContaining([`missing:${SENTINEL.appstore}`, `missing:${SENTINEL.storeBilling}`]),
    );
  });
});

describe("what a built app may and must hold natively", () => {
  const manifestUtf16 = file(
    "AndroidManifest.xml",
    "uses-permission com.android.vending.BILLING",
    "utf16le",
  );
  const dex = file("classes2.dex", "Lcom/android/billingclient/api/BillingClient;");

  it("refuses Play Billing in the APK, as the binary manifest's UTF-16 and as dex classes", () => {
    const apk = [file("assets/index.android.bundle", SENTINEL.cryptoPay), manifestUtf16, dex];
    // MUTATION: the UTF-16 search dropped - the binary manifest's permission goes unseen.
    expect(needles(judge("direct", apk, { native: true }))).toEqual([
      "forbidden:com.android.vending.BILLING",
      "forbidden:com/android/billingclient",
    ]);
    // A bundle check (not native) does not judge native files.
    expect(judge("direct", apk)).toEqual([]);
  });

  it("requires Play Billing in the Play build", () => {
    const bundle = file("assets/index.android.bundle", `${SENTINEL.play}${SENTINEL.storeBilling}`);
    expect(judge("play", [bundle, manifestUtf16, dex], { native: true })).toEqual([]);
    expect(needles(judge("play", [bundle], { native: true }))).toEqual([
      "missing:com.android.vending.BILLING",
      "missing:com/android/billingclient",
    ]);
  });
});

describe("the sentinels in the source", () => {
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
  }
  const files = walk(join(ROOT, "src"));
  const holders = (needle: string) =>
    files.filter(f => readFileSync(f, "utf8").includes(needle)).map(f => relative(ROOT, f));

  it.each([
    ["cryptoPay", ["src/channels/direct/index.ts"]],
    ["storeBilling", ["src/channels/store/channel.ts"]],
    ["appstore", ["src/channels/appstore/index.ts"]],
    ["play", ["src/channels/play/index.ts"]],
  ] as const)("%s lives in its channel's code alone", (key, where) => {
    // MUTATION: a sentinel copied into shared code - every bundle holds it.
    expect(holders(SENTINEL[key])).toEqual(where);
  });

  it("the store ops are named in the store's code alone", () => {
    // MUTATION: an op name in a shared table (the error registry) - in the APK's bundle.
    for (const op of ["store.begin", "store.claim", "store.refresh"]) {
      const outside = holders(op).filter(f => !f.startsWith("src/channels/store/"));
      expect([op, outside]).toEqual([op, []]);
      expect(holders(op)).toContain("src/channels/store/storeServer.ts");
    }
  });

  it("the closed checkout site and its op are named nowhere in the app (PAY-21)", () => {
    // MUTATION: websiteCheckout.ts back - the APK opens a closed site with a deleted op.
    expect(holders("premium.anchat")).toEqual([]);
    expect(holders("bridge-token")).toEqual([]);
    expect(holders("PREMIUM_PURCHASE_URL")).toEqual([]);
  });
});

describe("where the check runs", () => {
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };

  it("before every release build, for that build's channel, and on the artifact", () => {
    const release = read("scripts/release-build.mjs");
    // MUTATION: a release built without its channel's check, or its artifact unjudged.
    expect(release).toMatch(/"scripts\/channel-check\.mjs",\s*channel,\s*\]/);
    expect(release).toMatch(/"scripts\/channel-check\.mjs",\s*"--artifact",\s*out,\s*channel,/);
  });

  it("in verify, for every release combination: the three as the production app, the APK as the development app too", () => {
    // Both directions of the developer tools' check on real bundles (scripts/variant-scan.cjs).
    expect(pkg.scripts["channel:check"]).toBe(
      "ANCHAT_CONFIG_DIR=tests/fixtures/config APP_VARIANT=production node scripts/channel-check.mjs appstore play direct && " +
        "ANCHAT_CONFIG_DIR=tests/fixtures/config APP_VARIANT=development node scripts/channel-check.mjs direct",
    );
    expect(pkg.scripts.verify).toMatch(/pnpm channel:check/);
  });
});
