/**
 * attest-policy-lib — the judgement behind scripts/attest-policy.mjs: the
 * attestation policy a namespace holds is the one the
 * deployment writes for its app variant (attestation-policy.json of the
 * config overlay, scripts/deployment-config.cjs),
 * and is fit for the mode it is set to. Pure, so it is held by a spec
 * (tests/specs/attest-policy.test.ts) without a gateway.
 */

/**
 * Signing certificates anyone holds. React Native's template ships one
 * debug.keystore to every project in the world, so an APK signed with it
 * proves nothing about who built it: a namespace may MONITOR with it, never
 * enforce.
 */
const minLib = require("./min-build-lib.cjs");

const PUBLIC_SIGNING_DIGESTS = new Set([
  // The React Native template's android/app/debug.keystore (androiddebugkey).
  "fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c",
]);

/**
 * Whether an iPhone's attestation is PROVEN to survive a refresh. The app
 * sends the App Attest assertion with every refresh through the SDK (in the SDK since 0.3.9; tests/specs/ios-refresh-attestation.test.ts
 * holds the request it makes), but whether the gateway then keeps `att` in the token it
 * mints is not provable from the client log. Enforcing without that proof would
 * shut every iPhone out a quarter hour after it signs in. This is turned
 * true only after a device test shows an iPhone still attested past its first
 * refreshes, never before.
 *
 * PROVEN: an iPhone kept `att` in its token across 23 refreshes over ~22 h
 * with no `attest.refresh_dropped`; the Pixel and the Seeker the same.
 */
const IOS_REFRESH_PROVEN = true;

const MODES = new Set(["off", "monitor", "enforce"]);
const APPLE_ID = /^[A-Z0-9]{10}$/;
const DIGEST = /^[0-9a-f]{64}$/;

/**
 * The policy to PUT for `variant` in `mode`, with the namespace's minimum
 * builds (`app_min_builds`, read from the namespace — never from the
 * manifest, so the router and the gateway hold one number), or why it is
 * refused: `{ problems, body }`, `body` only when there are no problems.
 */
function policyFor(manifest, variant, mode, minimums) {
  const problems = [];
  // A call with no credential to a public function is not judged by the policy (0.4.7: `publicInvokeWithoutCredential`, the function's public flag read from its stored
  // config), so the functions sent with no session (the group log, the directory,
  // mailbox-peek, device-revoke-self) stay open under enforce. The refusal of enforce while they
  // existed is gone with the gateway bug.
  const entry = manifest?.[variant];
  if (!entry) return { problems: [`attestation-policy.json has no "${variant}"`], body: null };
  if (!MODES.has(mode)) problems.push(`--mode must be one of ${[...MODES].join(", ")}`);
  const { ios, android, reattest_interval: reattest } = entry;
  if (!ios || !APPLE_ID.test(ios.team_id ?? ""))
    problems.push("ios.team_id is not ten letters and digits");
  if (!ios?.bundle_id) problems.push("ios.bundle_id is missing");
  if ("min_bundle_version" in (ios ?? {}) || "min_version_code" in (android ?? {})) {
    problems.push(
      "the minimum builds are the namespace's (pnpm min-build), never the manifest's: remove min_bundle_version / min_version_code",
    );
  }
  if (!minimums || !Number.isInteger(minimums.ios) || !Number.isInteger(minimums.android)) {
    problems.push("the namespace's minimum builds were not read");
  }
  if (!android?.package) problems.push("android.package is missing");
  const digests = android?.signing_cert_digests ?? [];
  if (digests.length === 0) problems.push("android.signing_cert_digests is empty");
  for (const d of digests) {
    if (!DIGEST.test(d))
      problems.push(`android.signing_cert_digests: ${d} is not lowercase hex SHA-256`);
  }
  if (mode === "enforce" && !IOS_REFRESH_PROVEN) {
    problems.push(
      "an iOS refresh is not yet proven on a device to keep its attestation: enforcing would shut every iPhone out after its first refresh",
    );
  }
  if (mode === "enforce") {
    const open = digests.filter(d => PUBLIC_SIGNING_DIGESTS.has(d));
    if (open.length > 0) {
      problems.push(
        "android.signing_cert_digests holds the public React Native debug key: anyone can sign an APK with it, so it can be monitored, never enforced",
      );
    }
  }
  if (!/^\d+h$/.test(reattest ?? ""))
    problems.push('reattest_interval is not a whole number of hours, such as "168h"');
  if (problems.length > 0) return { problems, body: null };
  return {
    problems,
    body: {
      mode,
      ios: { ...ios, ...minLib.policyMinimums(minimums).ios },
      android: {
        ...android,
        signing_cert_digests: [...digests],
        ...minLib.policyMinimums(minimums).android,
      },
      reattest_interval: reattest,
    },
  };
}

/** What the gateway holds after the PUT, against what was sent: the fields that differ. */
function storedProblems(answer, body) {
  const problems = [];
  if (answer?.mode !== body.mode) problems.push(`the gateway holds mode ${answer?.mode}`);
  for (const side of ["ios", "android"]) {
    for (const [field, want] of Object.entries(body[side])) {
      const held = answer?.[side]?.[field];
      if (JSON.stringify(held) !== JSON.stringify(want)) {
        problems.push(`the gateway holds ${side}.${field} ${JSON.stringify(held)}`);
      }
    }
  }
  // The gateway prints a duration in Go's form: "168h" comes back "168h0m0s".
  if (String(answer?.reattest_interval ?? "").replace(/0m0s$/, "") !== body.reattest_interval) {
    problems.push(`the gateway holds reattest_interval ${answer?.reattest_interval}`);
  }
  return problems;
}

/**
 * Whether the policy names the app this environment builds: its iOS bundle id
 * and Android package are the variant's id as app.config.js builds it
 * (app-identity.json of the config overlay, scripts/app-identity.cjs). A fork's policy is its own file
 * — its team id and signing keys are its own too — and an id that is not the
 * build's would attest nothing it builds. `ids` is `appIdentity(env).ids`.
 */
function identityProblems(manifest, variant, ids) {
  const entry = manifest?.[variant];
  const want = ids?.[variant];
  if (!entry || !want) return [];
  const problems = [];
  if (entry.ios?.bundle_id !== want) {
    problems.push(
      `ios.bundle_id is ${entry.ios?.bundle_id}, this build is ${want} (app-identity.json): attestation-policy.json must name the app you build`,
    );
  }
  if (entry.android?.package !== want) {
    problems.push(
      `android.package is ${entry.android?.package}, this build is ${want} (app-identity.json): attestation-policy.json must name the app you build`,
    );
  }
  return problems;
}

/** Hours in a "<n>h" interval. */
function intervalHours(reattest) {
  return Number.parseInt(reattest, 10);
}

module.exports = {
  PUBLIC_SIGNING_DIGESTS,
  policyFor,
  identityProblems,
  storedProblems,
  intervalHours,
};
