/**
 * push-apns-lib — the judgement behind scripts/push-apns.mjs: the APNs
 * credential a namespace's gateway uses to reach this app's iPhones is the
 * operator's, from their vault, and fits the build it serves.
 *
 * The script gathers, this decides, so the decision is tested without
 * a vault or a gateway (tests/specs/push-apns.test.ts). Nothing here returns
 * or prints the p8 key: problems name a field, never its value.
 */

/** Each environment name, and the field of the gateway's credential it fills
 *  (Orama `pkg/push/providers/apns` Config). */
const FIELDS = {
  APNS_TEAM_ID: "team_id",
  APNS_KEY_ID: "key_id",
  APNS_BUNDLE_ID: "bundle_id",
  APNS_ENVIRONMENT: "environment",
  APNS_P8_KEY: "p8_key",
};

const { appIdentity } = require("./app-identity.cjs");

/**
 * What each app variant is, for APNs: its `aps-environment` entitlement
 * (app.config.js `VARIANTS`, held to it by the spec), and from that the APNs
 * environment its device tokens belong to — a development-signed build
 * registers sandbox tokens. A token sent to the other environment is refused by
 * Apple as BadDeviceToken, and the push never arrives. Its bundle id is the
 * one app.config.js builds from the same environment (app-identity.cjs).
 */
const VARIANTS = {
  development: { apsEnvironment: "development", environment: "sandbox" },
  production: { apsEnvironment: "production", environment: "production" },
};

// Apple's Team ID and Key ID are both ten upper-case letters and digits; the
// p8 file is named after the Key ID (AuthKey_<KEY_ID>.p8), which is how one
// gets written where the other belongs.
const APPLE_ID = /^[A-Z0-9]{10}$/;

/**
 * The credential to PUT, from the process's environment, or why it is refused. `{ problems, body }`: `body` only
 * when there are no problems.
 */
function apnsCredential(env, variant) {
  if (!VARIANTS[variant]) {
    return {
      problems: [`--variant must be one of ${Object.keys(VARIANTS).join(", ")}`],
      body: null,
    };
  }
  let ids;
  try {
    ids = appIdentity(env).ids;
  } catch (err) {
    return { problems: [err.message], body: null };
  }
  const want = { ...VARIANTS[variant], bundleId: ids[variant] };
  const problems = [];
  const body = {};
  for (const [name, field] of Object.entries(FIELDS)) {
    const value = env[name];
    if (typeof value !== "string" || value.trim() === "") {
      problems.push(`${name} is missing or empty`);
      continue;
    }
    body[field] = name === "APNS_P8_KEY" ? value : value.trim();
  }
  if (problems.length > 0) return { problems, body: null };

  for (const [name, field] of [
    ["APNS_TEAM_ID", "team_id"],
    ["APNS_KEY_ID", "key_id"],
  ]) {
    if (!APPLE_ID.test(body[field])) problems.push(`${name} is not ten letters and digits`);
  }
  if (body.team_id === body.key_id) {
    problems.push("APNS_TEAM_ID equals APNS_KEY_ID — one of them is the other's value");
  }
  if (body.bundle_id !== want.bundleId) {
    problems.push(`APNS_BUNDLE_ID is ${body.bundle_id}, the ${variant} build is ${want.bundleId}`);
  }
  if (body.environment !== want.environment) {
    problems.push(
      `APNS_ENVIRONMENT is ${body.environment}, the ${variant} build registers ${want.environment} tokens`,
    );
  }
  const p8 = body.p8_key.trim();
  if (!p8.startsWith("-----BEGIN PRIVATE KEY-----") || !p8.endsWith("-----END PRIVATE KEY-----")) {
    problems.push("APNS_P8_KEY is not the whole PEM, BEGIN and END PRIVATE KEY lines included");
  }
  return problems.length > 0 ? { problems, body: null } : { problems, body };
}

/**
 * What the gateway answered for the credential it holds, against the one sent:
 * stored, the same identifiers, a key held. The gateway never returns the key
 * itself (Validator.Redact), only whether it holds one.
 */
function storedProblems(answer, body) {
  if (answer?.configured !== true) return ["the gateway holds no APNs credential"];
  const r = answer.redacted ?? {};
  const problems = [];
  for (const field of ["team_id", "key_id", "bundle_id", "environment"]) {
    if (r[field] !== body[field]) problems.push(`the gateway holds ${field} ${r[field]}`);
  }
  if (r.has_p8_key !== true) problems.push("the gateway holds no p8 key");
  return problems;
}

module.exports = { FIELDS, VARIANTS, apnsCredential, storedProblems };
