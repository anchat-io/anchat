/**
 * deployment-config — the ONE reader of a deployment's own files, for every
 * script and for the app's build config (app.config.js, metro.config.js).
 *
 * The repository names no environment: no namespace, no gateway, no bundle id,
 * no pinned key. Whoever deploys AnChat keeps those in a directory of their own,
 * the CONFIG OVERLAY, named by `ANCHAT_CONFIG_DIR` (default `./config.local/`
 * at the repository root, which .gitignore keeps out of git). Its layout:
 *
 *   app-identity.json            bundle id, App Store id, link host, Apple team, Firebase projects
 *   networks.json                the Orama networks a gateway may be on (name → host)
 *                                and the one each app variant talks to
 *   deployments.json             named targets for the operator scripts
 *                                (`--deployment <name>`, scripts/deployment-args.cjs)
 *   .env.dev, .env.prod          the app's EXPO_PUBLIC_* per variant (pnpm env:pull)
 *   keys/directoryKeys.json      the pinned public keys, keyed by `<network>/<namespace>`
 *   keys/glogKeys.json             (pnpm directory-keys, token-keys, tier-keys,
 *   keys/glogReceiptKeys.json       glog-receipt-key, report-keys write them here)
 *   keys/introKeys.json
 *   keys/tierKeys.json
 *   keys/reportKeys.json
 *   namespace-keys.json          the namespace keys we own (deploy-guard)
 *   development-only.json        { "namespace": "<network>/<ns>" | null }: where the
 *                                development-only functions may exist
 *   attestation-policy.json      the device attestation policy, per variant
 *   release-signing.json         the production signing keys' digests (release builds)
 *   releases/builds.json         the production builds released, per channel
 *   google-services.dev.json     the Firebase config of the Google Play build
 *   google-services.prod.json      (only a `play` build reads it)
 *   forbidden-literals.json      optional: values of yours the public tree must never
 *                                name, checked by tests/specs/no-deployment-literals.test.ts
 *
 * `config.example/` holds one example of each, with obviously fake values.
 * A required file that is missing is an error naming the path it looked at and
 * how to make it (docs/run-your-own.md); nothing falls back to a built-in value.
 */
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { isAbsolute, join, resolve } = require("node:path");

const ROOT = resolve(__dirname, "..");
const DEFAULT_DIR = "config.local";
const DOC = "docs/run-your-own.md";

/** The overlay's files, by the name every reader asks for. */
const FILES = {
  appIdentity: "app-identity.json",
  networks: "networks.json",
  deployments: "deployments.json",
  envDevelopment: ".env.dev",
  envProduction: ".env.prod",
  directoryKeys: "keys/directoryKeys.json",
  glogKeys: "keys/glogKeys.json",
  glogReceiptKeys: "keys/glogReceiptKeys.json",
  introKeys: "keys/introKeys.json",
  tierKeys: "keys/tierKeys.json",
  reportKeys: "keys/reportKeys.json",
  namespaceKeys: "namespace-keys.json",
  developmentOnly: "development-only.json",
  attestationPolicy: "attestation-policy.json",
  releaseSigning: "release-signing.json",
  releaseBuilds: "releases/builds.json",
  googleServicesDevelopment: "google-services.dev.json",
  googleServicesProduction: "google-services.prod.json",
  forbiddenLiterals: "forbidden-literals.json",
};

/** The pinned public keys the app bundle imports (`@deployment/<name>`, metro.config.js). */
const PIN_FILES = [
  "directoryKeys",
  "glogKeys",
  "glogReceiptKeys",
  "introKeys",
  "tierKeys",
  "reportKeys",
];

/** Every overlay file the app bundle imports: the pins and the network table. */
const BUNDLED_FILES = [...PIN_FILES, "networks"];

/** How each file is made, said with the error when it is missing. */
const HOW = {
  appIdentity: "copy config.example/app-identity.json and name your own app",
  networks:
    "copy config.example/networks.json and name your Orama networks' hosts and each variant's network",
  deployments:
    "copy config.example/deployments.json and name your targets (CLI network, network, namespace, variant)",
  envDevelopment: "run `pnpm env:pull --variant development …`",
  envProduction: "run `pnpm env:pull --variant production …`",
  directoryKeys: "run `pnpm directory-keys --deployment <deployment>`",
  glogKeys: "run `pnpm token-keys --deployment <deployment> --family glog`",
  glogReceiptKeys: "run `pnpm glog-receipt-key --deployment <deployment>`",
  introKeys: "run `pnpm token-keys --deployment <deployment> --family intro`",
  tierKeys: "run `pnpm tier-keys --deployment <deployment>`",
  reportKeys: "run `pnpm report-keys --deployment <deployment>`",
  namespaceKeys: "copy config.example/namespace-keys.json and list the keys you own",
  developmentOnly:
    "copy config.example/development-only.json and name your development namespace as <network>/<namespace> (or null)",
  attestationPolicy:
    "copy config.example/attestation-policy.json and name your app and signing certificate",
  releaseSigning:
    "copy config.example/release-signing.json and name your production signing keys' digests",
  releaseBuilds: "copy config.example/releases/builds.json (release builds only)",
  googleServicesDevelopment: "download it from your Firebase project (Google Play builds only)",
  googleServicesProduction: "download it from your Firebase project (Google Play builds only)",
};

class MissingConfigError extends Error {
  constructor(name, path) {
    super(
      `${path} is missing: the config overlay (ANCHAT_CONFIG_DIR, default ./${DEFAULT_DIR}/) ` +
        `holds this deployment's ${FILES[name]}; ${HOW[name]} (${DOC}).`,
    );
    this.name = "MissingConfigError";
    this.configName = name;
    this.path = path;
  }
}

/**
 * The overlay directory: `ANCHAT_CONFIG_DIR` (relative to the repository root
 * when not absolute), else `<root>/config.local`. An empty value is an error,
 * never "the default".
 */
function configDir(env = process.env, root = ROOT) {
  const v = env.ANCHAT_CONFIG_DIR;
  if (v === undefined) return join(root, DEFAULT_DIR);
  if (v.trim() === "") throw new Error("ANCHAT_CONFIG_DIR is set but empty");
  return isAbsolute(v) ? v : resolve(root, v);
}

function fileName(name) {
  const f = FILES[name];
  if (!f) throw new Error(`deployment-config: ${JSON.stringify(name)} is not an overlay file`);
  return f;
}

/** Where `name` lives in the overlay (whether or not it exists). */
function configPath(name, env = process.env, root = ROOT) {
  return join(configDir(env, root), fileName(name));
}

/** The path of `name`, which must exist; MissingConfigError otherwise. */
function requireConfigPath(name, env = process.env, root = ROOT) {
  const path = configPath(name, env, root);
  if (!existsSync(path)) throw new MissingConfigError(name, path);
  return path;
}

/** `name` parsed as JSON; MissingConfigError when absent, a named error when malformed. */
function readConfigJson(name, env = process.env, root = ROOT) {
  const path = requireConfigPath(name, env, root);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path} does not read as JSON: ${e.message}`);
  }
}

/**
 * The pin file `name` for a writer (the pin scripts): its current content, or
 * `{}` when the overlay directory exists and the file does not yet (the first
 * pin creates it). A missing overlay directory is an error: a pin written
 * into a directory nobody chose would never reach a build.
 */
function readPinsForWrite(name, env = process.env, root = ROOT) {
  if (!PIN_FILES.includes(name)) throw new Error(`deployment-config: ${name} is not a pin file`);
  const dir = configDir(env, root);
  if (!existsSync(dir)) {
    throw new Error(
      `${dir} does not exist: create the config overlay first (ANCHAT_CONFIG_DIR, default ./${DEFAULT_DIR}/; ${DOC})`,
    );
  }
  const path = configPath(name, env, root);
  if (!existsSync(path)) return { path, pins: {}, created: true };
  return { path, pins: readConfigJson(name, env, root), created: false };
}

/** The name the app imports an overlay file by: `@deployment/<name>` (metro.config.js). */
const DEPLOYMENT_MODULE = /^@deployment\/([A-Za-z]+)$/;

/**
 * A Metro `resolveRequest` that maps `@deployment/<name>` (a pin file or the
 * network table) to the overlay's file and hands every other name on (to `next`,
 * or Metro's own). A name the app does not bundle, or a file the overlay lacks,
 * fails the bundle by name.
 * The overlay is read where the bundle is made, never copied into src/: a copy
 * left from another deployment would be bundled without a word.
 */
function deploymentResolveRequest(next, env = process.env, root = ROOT) {
  return (context, moduleName, platform) => {
    const m = DEPLOYMENT_MODULE.exec(moduleName);
    if (m) {
      if (!BUNDLED_FILES.includes(m[1])) {
        throw new Error(
          `${moduleName} is not a file the app bundles from the config overlay (${BUNDLED_FILES.join(", ")})`,
        );
      }
      return { type: "sourceFile", filePath: requireConfigPath(m[1], env, root) };
    }
    if (next) return next(context, moduleName, platform);
    return context.resolveRequest(context, moduleName, platform);
  };
}

/** The overlay file of each app variant's env (`pnpm env:pull`). */
const ENV_FILE_OF = { development: "envDevelopment", production: "envProduction" };

/** One NAME=value line of an env file `env:pull` wrote, or undefined. */
function envValue(text, name) {
  // env:pull writes one NAME=value per line (infisical-lib renderDotenv); a
  // namespace and a gateway URL need no quoting, so none reaches these names.
  const line = text.split("\n").find(l => l.startsWith(`${name}=`));
  return line
    ?.slice(name.length + 1)
    .trim()
    .replace(/^"(.*)"$/, "$1");
}

/**
 * The target a variant's env file in the overlay names: `{ namespace, gateway }`
 * (EXPO_PUBLIC_NAMESPACE, EXPO_PUBLIC_GATEWAY_BASE_URL's first URL), or undefined
 * when the overlay holds no such file. A file that names either not is an error:
 * env:pull writes every name `.env.example` documents.
 */
function envTarget(variant, env = process.env, root = ROOT) {
  const name = ENV_FILE_OF[variant];
  if (!name) throw new Error(`deployment-config: ${JSON.stringify(variant)} is not an app variant`);
  const path = configPath(name, env, root);
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  const namespace = envValue(text, "EXPO_PUBLIC_NAMESPACE");
  const gateway = envValue(text, "EXPO_PUBLIC_GATEWAY_BASE_URL")?.split(",")[0]?.trim();
  if (typeof namespace !== "string" || namespace === "" || !gateway) {
    throw new Error(
      `${path} names no EXPO_PUBLIC_NAMESPACE or EXPO_PUBLIC_GATEWAY_BASE_URL: write it again with \`pnpm env:pull\` (${DOC})`,
    );
  }
  return { namespace, gateway };
}

/**
 * Holds every pin file of the overlay to an entry for `namespaceId`
 * (`<network>/<namespace>`), the one the build talks to: a build whose pins name
 * another namespace would refuse every token, certificate and directory lookup at
 * run time. Throws naming each file that lacks it and how to pin it.
 */
function requirePinsFor(namespaceId, env = process.env, root = ROOT) {
  if (typeof namespaceId !== "string" || !namespaceId.includes("/")) {
    throw new Error(
      "the build names no <network>/<namespace>: the variant's env file in the config overlay " +
        `(\`pnpm env:pull\`) names its gateway and namespace (${DOC})`,
    );
  }
  const missing = [];
  for (const name of PIN_FILES) {
    const pins = readConfigJson(name, env, root);
    if (pins === null || typeof pins !== "object" || !Object.hasOwn(pins, namespaceId)) {
      missing.push(`${configPath(name, env, root)} (${HOW[name]})`);
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `the build talks to ${namespaceId}, and these pin no key for it:\n  ${missing.join("\n  ")}`,
    );
  }
}

/** Writes a pin file the writer read through readPinsForWrite. */
function writePins(path, pins) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${JSON.stringify(pins, null, 2)}\n`);
}

module.exports = {
  ROOT,
  DEFAULT_DIR,
  FILES,
  PIN_FILES,
  BUNDLED_FILES,
  MissingConfigError,
  configDir,
  configPath,
  requireConfigPath,
  readConfigJson,
  readPinsForWrite,
  writePins,
  deploymentResolveRequest,
  envTarget,
  requirePinsFor,
};
