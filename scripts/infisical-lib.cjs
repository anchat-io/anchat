/**
 * infisical-lib — the judgement behind scripts/secrets-sync.mjs and
 * scripts/env-pull.mjs: what the source holds for a
 * namespace — a dotenv file or an Infisical environment (secret-source-lib.cjs)
 * — is exactly what its readers read, the functions or the app, and it belongs
 * to that namespace.
 *
 * The scripts gather, this decides, so the decision is tested without a
 * source or a namespace (tests/specs/infisical.test.ts). `readNames` and
 * `readAppNames` are the readers of the filesystem here; everything else is
 * pure. Nothing here prints a value — only names, and why one is refused;
 * `renderDotenv` returns them, for the file it is the text of.
 */

const { readdirSync, readFileSync, statSync } = require("node:fs");
const { join } = require("node:path");
const { shapeOf } = require("./shape.cjs");

const trimSlash = url => url.replace(/\/+$/, "");

/**
 * A secret a function reads: `oh.GetSecret("NAME")`, or a wrapper of it called
 * `secret("NAME")` (rpc-btc-http reads its own that way). Tests are not
 * functions.
 */
const READ_SECRET = /\b(?:GetSecret|secret)\("([A-Z][A-Z0-9_]+)"\)/g;

/** Every secret name any function in `serverlessDir` reads, sorted. */
function readNames(serverlessDir) {
  const names = new Set();
  const walk = dir => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else if (entry.endsWith(".go") && !entry.endsWith("_test.go")) {
        for (const m of readFileSync(path, "utf8").matchAll(READ_SECRET)) names.add(m[1]);
      }
    }
  };
  walk(serverlessDir);
  return [...names].sort();
}

/** The app's configuration names: the keys `.env.example` documents, which
 *  src/config/env.ts validates at launch. In the file's order. */
function readAppNames(envExamplePath) {
  return readFileSync(envExamplePath, "utf8")
    .split("\n")
    .map(line => line.match(/^([A-Z][A-Z0-9_]*)=/)?.[1])
    .filter(Boolean);
}

/**
 * `infisical export --format=json` → Map name → value. The CLI prints either a
 * list of `{ key, value }` (some versions name them `secretKey` /
 * `secretValue`) or one `{ NAME: value }` object. Anything else is an error,
 * never an empty answer: a format that stopped parsing must not read as "this
 * folder holds nothing".
 */
function parseExport(out) {
  let parsed;
  try {
    parsed = JSON.parse(out);
  } catch {
    throw new Error("the Infisical export is not JSON");
  }
  const secrets = new Map();
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const key = item?.key ?? item?.secretKey;
      const value = item?.value ?? item?.secretValue;
      if (typeof key !== "string" || typeof value !== "string") {
        throw new Error("an entry of the Infisical export has no key and value");
      }
      secrets.set(key, value);
    }
    return secrets;
  }
  if (parsed && typeof parsed === "object") {
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value !== "string") {
        throw new Error(`${key} in the Infisical export is not a string`);
      }
      secrets.set(key, value);
    }
    return secrets;
  }
  throw new Error("the Infisical export is neither a list nor an object of secrets");
}

const FUNCTIONS = { one: "a function", none: "no function" };
const APP = { one: "the app", none: "nothing in the app" };

/**
 * What stops a sync, as reasons naming secrets — never their values. The
 * source must name every name its reader reads and nothing it does not read: a
 * name nothing asks for is either a typo of one that is missing or something
 * that does not belong there. Each required name has a value. An OPTIONAL name
 * (secrets-catalog.cjs) may be empty, which means "not configured": the sync
 * sets nothing for it and the feature it serves is off. `reader` says who reads
 * them (FUNCTIONS or APP), `source` how the source is named in the reasons.
 * `markers` are the source's own names, read by no reader: they say which
 * namespace the source is for (NAMESPACE_GATEWAY_URL, secrets-catalog.cjs
 * FROM_NAMESPACE), are judged by namespaceProblems and are never set.
 */
function judgeSecrets(names, secrets, { reader, source, optional, markers = [] }) {
  if (!reader || typeof source !== "string" || !Array.isArray(optional) || !Array.isArray(markers)) {
    throw new Error("judgeSecrets: reader, source and optional are required");
  }
  const problems = [];
  for (const name of names) {
    if (!secrets.has(name)) {
      problems.push(
        optional.includes(name)
          ? `${name}: ${reader.one} reads it, ${source} does not name it (optional: an empty value leaves it not configured)`
          : `${name}: ${reader.one} reads it, ${source} does not hold it`,
      );
    } else if (secrets.get(name) === "" && !optional.includes(name)) {
      problems.push(`${name}: empty in ${source}, and it is required`);
    }
  }
  for (const name of secrets.keys()) {
    if (!names.includes(name) && !markers.includes(name)) {
      problems.push(`${name}: in ${source}, read by ${reader.none}`);
    }
  }
  return problems;
}

/** The names the source gives a value: the ones a sync sets. */
function configuredNames(names, secrets) {
  return names.filter(name => (secrets.get(name) ?? "") !== "");
}

/** The optional names the source leaves empty: not configured, their features off. */
function unconfiguredNames(optional, secrets) {
  return optional.filter(name => secrets.get(name) === "");
}

/** Any Orama key, runtime or service (`orama_<rk|sk>_<payload>_<checksum>`). */
const ORAMA_KEY = /^orama_(rk|sk)_[0-9A-Za-z]+_[0-9A-Za-z]+$/;

/**
 * Whether the functions' source is this namespace's own: its
 * NAMESPACE_GATEWAY_URL (secrets-catalog.cjs FROM_NAMESPACE) must be the
 * namespace gateway the CLI is signed in to, or a sync would write one
 * namespace's secrets into another. The source must name it: nothing else in it
 * says which namespace it is for. Returns reasons, never values.
 */
function namespaceProblems(secrets, namespace, namespaceGateway) {
  const url = secrets.get(NAMESPACE_MARKER);
  if (url === undefined || url.trim() === "") {
    return [`${NAMESPACE_MARKER}: the source does not name its namespace's gateway`];
  }
  if (trimSlash(url.trim()) !== trimSlash(namespaceGateway)) {
    return [`${NAMESPACE_MARKER} is not the gateway of "${namespace}"`];
  }
  return [];
}

/** The source's own name for the namespace it is for (secrets-catalog.cjs FROM_NAMESPACE). */
const NAMESPACE_MARKER = "NAMESPACE_GATEWAY_URL";

/**
 * Whether the app's values point at this namespace: its name, and exactly its
 * gateway — the app holds one namespace, never a list that mixes two. And none
 * of them is an Orama key: the app holds none, and whatever is
 * in the app's folder is inlined into a bundle anyone can unpack. Returns
 * reasons, never values.
 */
function appNamespaceProblems(vars, namespace, namespaceGateway) {
  const problems = [];
  const name = vars.get("EXPO_PUBLIC_NAMESPACE");
  if (name !== undefined && name !== namespace) {
    problems.push(`EXPO_PUBLIC_NAMESPACE is not "${namespace}"`);
  }
  const urls = (vars.get("EXPO_PUBLIC_GATEWAY_BASE_URL") ?? "")
    .split(",")
    .map(u => trimSlash(u.trim()))
    .filter(Boolean);
  if (urls.length !== 1 || urls[0] !== trimSlash(namespaceGateway)) {
    problems.push(`EXPO_PUBLIC_GATEWAY_BASE_URL is not the gateway of "${namespace}"`);
  }
  for (const [name, value] of vars) {
    if (ORAMA_KEY.test(value.trim())) {
      problems.push(`${name} holds an Orama key: the app ships none, and a bundle gives it away`);
    }
  }
  return problems;
}

/** `orama function secrets list` → the names it lists. */
function parseSecretsList(out) {
  if (/^No secrets found/m.test(out)) return [];
  if (!/^Secrets \(\d+\):/m.test(out)) throw new Error("the secrets list is not the CLI's");
  return out
    .split("\n")
    .filter(line => /^\s{2}\S/.test(line))
    .map(line => line.trim());
}

/**
 * `GET /v1/functions/secrets` (core secrets_handler.go HandleListSecrets) → the
 * names it lists; never a value, the route returns none. The count must agree
 * with the names; Go answers a nil list as null, which only count 0 excuses.
 */
function parseSecretNames(answer) {
  const names = answer?.secrets;
  if (names === null && answer.count === 0) return [];
  if (
    !Array.isArray(names) ||
    answer.count !== names.length ||
    names.some(n => typeof n !== "string" || n === "")
  ) {
    const bad = Array.isArray(names) ? names.findIndex(n => typeof n !== "string" || n === "") : -1;
    throw new Error(
      `could not read the secrets list: ${shapeOf(names)}, count ${shapeOf(answer?.count)}, first bad name ${bad}`,
    );
  }
  return names;
}

/** What a dotenv line carries unquoted and reads back unchanged. */
const DOTENV_SAFE = /^[A-Za-z0-9_:/.,+=@%-]*$/;

/**
 * The env file: a header, then one `NAME=value` per name, in `names`' order. A
 * value outside the safe set is refused by name rather than quoted — every
 * value here is a URL, a key or a flag, and one that is not is a mistake.
 */
function renderDotenv(names, vars, header) {
  const bad = names.filter(n => !DOTENV_SAFE.test(vars.get(n) ?? ""));
  if (bad.length > 0) throw new Error(`not a plain value: ${bad.join(", ")}`);
  return [...header.map(line => `# ${line}`), ...names.map(n => `${n}=${vars.get(n)}`), ""].join(
    "\n",
  );
}

module.exports = {
  READ_SECRET,
  FUNCTIONS,
  APP,
  readNames,
  readAppNames,
  parseExport,
  judgeSecrets,
  configuredNames,
  unconfiguredNames,
  namespaceProblems,
  appNamespaceProblems,
  parseSecretsList,
  parseSecretNames,
  renderDotenv,
};
