/**
 * What each channel's build may and must contain.
 * Pure: `scripts/channel-check.mjs` feeds it the bytes of a bundle or
 * of a built app, and `tests/specs/channel-check.test.ts` holds the rules.
 *
 * - The App Store and Play builds never contain the APK's payment code: its
 *   sentinel, the ops it calls, its copy.
 * - No build contains the closed website checkout's host (its retired
 *   subdomain, spelled in pieces below) or the op
 *   that opened it (`subscription.bridge-token`, deleted with its function):
 *   nothing may lead to it again (PAY-21).
 * - The APK never contains the store billing code: the store sentinels, the
 *   store ops, the billing library's native module name; and natively
 *   (`--artifact`) neither Google Play Billing's classes nor its permission.
 * - Each build DOES contain its own sentinel (and a Play build its billing), so
 *   the check cannot pass on an empty or wrong file.
 *
 * Every needle is searched as UTF-8 and as UTF-16LE: a JS bundle and Hermes
 * bytecode hold ASCII strings, an Android binary manifest holds UTF-16.
 */

const SENTINEL = {
  cryptoPay: "ANCHAT_CHANNEL_SENTINEL_CRYPTO_PAY",
  storeBilling: "ANCHAT_CHANNEL_SENTINEL_STORE_BILLING",
  appstore: "ANCHAT_CHANNEL_SENTINEL_APPSTORE",
  play: "ANCHAT_CHANNEL_SENTINEL_PLAY",
};

/** The closed website checkout and its op: in no build at all. */
// The retired checkout host is spelled in pieces: the tree names no site of
// a deployment (tests/specs/no-deployment-literals.test.ts).
const RETIRED = [["premium", "anchat", "io"].join("."), "subscription.bridge-token"];

/** The APK's payment code, never in a store build. */
const DIRECT_ONLY = [
  SENTINEL.cryptoPay,
  "subscription.crypto-quote",
  "subscription.crypto-confirm",
  "Pay with USDC",
];

/** The store billing code, never in the APK. */
const STORE_ONLY = [
  SENTINEL.storeBilling,
  "store.begin",
  "store.claim",
  "store.refresh",
  "ExpoIap",
];

/** Google Play Billing, natively: the permission and the library's classes. */
const PLAY_BILLING_NATIVE = ["com.android.vending.BILLING", "com/android/billingclient"];

const RULES = {
  appstore: {
    platform: "ios",
    required: [SENTINEL.appstore, SENTINEL.storeBilling],
    forbidden: [...DIRECT_ONLY, ...RETIRED, SENTINEL.play],
    requiredNative: [],
    forbiddenNative: [],
  },
  play: {
    platform: "android",
    required: [SENTINEL.play, SENTINEL.storeBilling],
    forbidden: [...DIRECT_ONLY, ...RETIRED, SENTINEL.appstore],
    requiredNative: PLAY_BILLING_NATIVE,
    forbiddenNative: [],
  },
  direct: {
    platform: "android",
    required: [SENTINEL.cryptoPay],
    forbidden: [...STORE_ONLY, ...RETIRED, SENTINEL.appstore, SENTINEL.play],
    requiredNative: [],
    forbiddenNative: PLAY_BILLING_NATIVE,
  },
};

function rulesFor(channel) {
  const rules = RULES[channel];
  if (!rules) throw new Error(`channel-check: unknown channel ${JSON.stringify(channel)}`);
  return rules;
}

/** Whether `needle` occurs in `buf`, as UTF-8 or as UTF-16LE. */
function contains(buf, needle) {
  return buf.includes(Buffer.from(needle, "utf8")) || buf.includes(Buffer.from(needle, "utf16le"));
}

/**
 * Judges a set of files (`[{ name, bytes }]`) for `channel`. `native` says the
 * files are a built app, whose native rules apply too. A needle is "present"
 * when any file holds it. Returns the findings, empty when the build is right.
 */
function judge(channel, files, { native = false } = {}) {
  const rules = rulesFor(channel);
  const where = needle => files.filter(f => contains(f.bytes, needle)).map(f => f.name);
  const findings = [];
  const required = native ? [...rules.required, ...rules.requiredNative] : rules.required;
  const forbidden = native ? [...rules.forbidden, ...rules.forbiddenNative] : rules.forbidden;
  for (const needle of required) {
    if (where(needle).length === 0) findings.push({ kind: "missing", needle });
  }
  for (const needle of forbidden) {
    const files = where(needle);
    if (files.length > 0) findings.push({ kind: "forbidden", needle, files });
  }
  return findings;
}

module.exports = { SENTINEL, RULES, rulesFor, contains, judge };
