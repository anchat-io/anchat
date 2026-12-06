/**
 * app-identity — who this build is to the stores and the phone: the bundle
 * id / Android package of each variant, the App Store id, the group-link host,
 * the Apple team and each variant's Firebase project. The repository names none: they are the deployment's,
 * in the config overlay's `app-identity.json` (scripts/deployment-config.cjs,
 * `ANCHAT_CONFIG_DIR`; docs/run-your-own.md):
 *
 *   {
 *     "app_id": "com.example.anchat",          the production id, reverse-DNS;
 *                                              the development variant is `<id>.dev`
 *     "app_store_id": "<digits>" | null,       the production app's App Store id
 *     "link_host": "<host>" | null,            the https host of group links
 *                                              (universal links, App Links)
 *     "apple_team_id": "<10 chars>" | null,    the Apple team that signs both variants
 *     "firebase_project_development": "<id>" | null,   the Firebase project of each
 *     "firebase_project_production": "<id>" | null     variant's Google Play build
 *   }
 *
 * Every field is required, null where the deployment has none: a missing or
 * malformed one is an error naming the file, never a built-in value. Read by
 * app.config.js (the bundle id feeds the notification and share extensions'
 * groups through plugins/notifyIds.js and plugins/shareIntentConfig.js) and by
 * the scripts that need the bundle id (push-apns, attest-policy, min-build),
 * so one file reaches every place the id is built from.
 */
const { readConfigJson, configPath } = require("./deployment-config.cjs");

// Each segment starts with a letter: Android's package rule, which iOS accepts.
const APP_ID = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const APP_STORE_ID = /^[0-9]{6,12}$/;
// A lowercase DNS host name with at least one dot, no scheme, port or path.
const APPLE_TEAM_ID = /^[A-Z0-9]{10}$/;
const FIREBASE_PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const LINK_HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const FIELDS = {
  app_id: { form: APP_ID, what: "a reverse-DNS app id like com.example.anchat", nullable: false },
  app_store_id: { form: APP_STORE_ID, what: "an App Store id (digits) or null", nullable: true },
  link_host: {
    form: LINK_HOST,
    what: "a host name like links.example.com, or null",
    nullable: true,
  },
  apple_team_id: { form: APPLE_TEAM_ID, what: "an Apple team id or null", nullable: true },
  firebase_project_development: {
    form: FIREBASE_PROJECT,
    what: "a Firebase project id or null",
    nullable: true,
  },
  firebase_project_production: {
    form: FIREBASE_PROJECT,
    what: "a Firebase project id or null",
    nullable: true,
  },
};

/** The identity a parsed `app-identity.json` names. Throws on anything malformed. */
function parseAppIdentity(json, where = "app-identity.json") {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new Error(`${where} is not an object`);
  }
  for (const key of Object.keys(json)) {
    if (!Object.hasOwn(FIELDS, key)) throw new Error(`${where}: unknown field ${key}`);
  }
  const out = {};
  for (const [key, { form, what, nullable }] of Object.entries(FIELDS)) {
    if (!Object.hasOwn(json, key)) throw new Error(`${where}: ${key} is required (${what})`);
    const v = json[key];
    if (v === null && nullable) {
      out[key] = null;
      continue;
    }
    if (typeof v !== "string" || !form.test(v)) {
      throw new Error(`${where}: ${key} is not ${what} (got ${JSON.stringify(v)})`);
    }
    out[key] = v;
  }
  return {
    ids: { development: `${out.app_id}.dev`, production: out.app_id },
    appStoreId: out.app_store_id,
    linkHost: out.link_host,
    appleTeamId: out.apple_team_id,
    firebaseProjects: {
      development: out.firebase_project_development,
      production: out.firebase_project_production,
    },
  };
}

/** The identity of the overlay `env` names (ANCHAT_CONFIG_DIR). */
function appIdentity(env = process.env) {
  return parseAppIdentity(readConfigJson("appIdentity", env), configPath("appIdentity", env));
}

module.exports = { appIdentity, parseAppIdentity };
