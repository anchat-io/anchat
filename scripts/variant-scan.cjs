/**
 * What each variant's bundle may and must contain: the developer tools in the development app's
 * bundle alone (`scripts/metro-variants.cjs`).
 *
 * Pure: `scripts/channel-check.mjs` feeds it the bytes of a bundle or of a built app, beside the
 * channel's rules, and `tests/specs/variant-scan.test.ts` holds the rules.
 *
 * - The production bundle holds no developer tool: no development sentinel, no developer route,
 *   no row label, no refusal or log name of a tool.
 * - Each bundle DOES hold its own sentinel, and the development bundle its routes, so the check
 *   cannot pass on an empty or wrong file.
 * - No release-mode bundle of either variant holds a debug helper of a Metro-served bundle
 *   (`__DEV__` code, folded away by the bundler).
 *
 * Every needle is searched as UTF-8 and as UTF-16LE (`channel-scan.cjs` `contains`): a JS bundle
 * and Hermes bytecode hold ASCII strings.
 */
const { contains } = require("./channel-scan.cjs");

const SENTINEL = {
  development: "ANCHAT_VARIANT_SENTINEL_DEVELOPMENT",
  production: "ANCHAT_VARIANT_SENTINEL_PRODUCTION",
};

/** The same, for the infrastructure hooks the composition root wires (`@variant/dev-infra`). */
const INFRA_SENTINEL = {
  development: "ANCHAT_VARIANT_INFRA_SENTINEL_DEVELOPMENT",
  production: "ANCHAT_VARIANT_INFRA_SENTINEL_PRODUCTION",
};

/** What only the development app's tools hold: in no production bundle. */
const DEVELOPMENT_ONLY = [
  SENTINEL.development,
  INFRA_SENTINEL.development,
  "door-claim-malformed",
  "dev-tools/",
  "drain-prekeys",
  "break-phone-store-key",
  "Drain a contact's prekeys (testing)",
  "Break the phone store key (testing)",
  "a test tool of the development build only",
  "key_broken_for_testing",
  "The tier switch was refused",
];

/** The helpers of a Metro-served bundle (`if (__DEV__)`): in no release-mode bundle at all. */
const DEBUG_ONLY = ["debugCallSignaling", "relayProbe", "startup.mark"];

const RULES = {
  development: {
    required: [SENTINEL.development, INFRA_SENTINEL.development, "dev-tools/drain-prekeys"],
    forbidden: [SENTINEL.production, INFRA_SENTINEL.production, ...DEBUG_ONLY],
  },
  production: {
    required: [SENTINEL.production, INFRA_SENTINEL.production],
    forbidden: [...DEVELOPMENT_ONLY, ...DEBUG_ONLY],
  },
};

function variantRulesFor(variant) {
  const rules = RULES[variant];
  if (!rules) throw new Error(`variant-check: unknown variant ${JSON.stringify(variant)}`);
  return rules;
}

/**
 * Judges a set of files (`[{ name, bytes }]`) for `variant`. A needle is "present" when any file
 * holds it. Returns the findings, empty when the bundle is right.
 */
function judgeVariant(variant, files) {
  const rules = variantRulesFor(variant);
  const where = needle => files.filter(f => contains(f.bytes, needle)).map(f => f.name);
  const findings = [];
  for (const needle of rules.required) {
    if (where(needle).length === 0) findings.push({ kind: "missing", needle });
  }
  for (const needle of rules.forbidden) {
    const found = where(needle);
    if (found.length > 0) findings.push({ kind: "forbidden", needle, files: found });
  }
  return findings;
}

module.exports = {
  SENTINEL,
  INFRA_SENTINEL,
  DEVELOPMENT_ONLY,
  DEBUG_ONLY,
  RULES,
  variantRulesFor,
  judgeVariant,
};
