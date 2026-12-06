/**
 * reserved-names-lib — the judgement behind scripts/reserved-names.mjs: the command line, the requests, and the list file. Pure, so it is
 * held by a spec (tests/specs/reserved-names-script.test.ts) without a gateway.
 * The function checks everything again and is the authority.
 *
 * NO RESERVED NAME IS WRITTEN IN THE REPO. The list
 * an operator loads lives in a file OUTSIDE the repo (its ops repo), passed
 * with `hold --from-file`; a path inside this repo is refused, so the list is
 * never committed here by accident.
 */

const { isAbsolute, relative, resolve } = require("node:path");

const COMMANDS = ["hold", "release", "grant", "revoke", "list"];
const VALUED = [
  "--network",
  "--namespace",
  "--note",
  "--kind",
  "--to-username",
  "--hours",
  "--from-file",
];
const FLAGS = ["--dry-run", "--contains", "--all"];
const KINDS = ["username", "slug"];
const MAX_HOURS = 72;
/** The most names one call sends; a longer list goes in parts. */
const CHUNK = 500;

const USERNAME = /^[a-z][a-z0-9_]{0,31}$/;
/** A held pattern: 3-20 lower-case letters and digits (oh.IsPattern). */
const PATTERN = /^[a-z0-9]{3,20}$/;
const ACCOUNT = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const SLUG = /^[a-z0-9](-?[a-z0-9])*$/;

/** A name canonical for `kind`: a username lower case with `_`, a slug lower case with `-`, 3-30. */
function isCanonical(name, kind) {
  if (kind === "username") return USERNAME.test(name);
  if (kind === "slug") return name.length >= 3 && name.length <= 30 && SLUG.test(name);
  return false;
}

/** A name a hold takes: canonical for either kind. */
function holdable(name) {
  return isCanonical(name, "username") || isCanonical(name, "slug");
}

/** The words that are neither a flag nor a flag's value. */
function commandWords(argv) {
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    if (VALUED.includes(argv[i])) i++;
    else if (!argv[i].startsWith("--")) words.push(argv[i]);
  }
  return words;
}

/** Problems with the command line as a whole. */
function argumentProblems(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUED.includes(a)) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) out.push(`${a} needs a value`);
      i++;
    } else if (a.startsWith("--") && !FLAGS.includes(a)) {
      out.push(`unknown flag ${a}`);
    }
  }
  if (!COMMANDS.includes(commandWords(argv)[0])) out.push(`the command is ${COMMANDS.join(", ")}`);
  return out;
}

/**
 * Why the list file at `path` may not be read ("" when it may): it must lie
 * OUTSIDE the repo at `root`, its real path judged (a link into the repo is
 * inside it). `realpath` is fs.realpathSync, passed in.
 */
function listFileProblem(path, root, realpath) {
  if (typeof path !== "string" || path === "") return "--from-file needs a path";
  let real;
  let realRoot;
  try {
    real = realpath(resolve(path));
    realRoot = realpath(resolve(root));
  } catch (err) {
    return `--from-file: ${err.code === "ENOENT" ? "no such file" : "the file cannot be read"}`;
  }
  const rel = relative(realRoot, real);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    return "--from-file is inside the repo: the reserved list is kept outside it (the ops repo), never here";
  }
  return "";
}

/**
 * The names of a list file: one a line, trimmed and lower-cased; blank lines
 * and `#` comments skipped. Each is judged by the function, not dropped here.
 */
function namesOf(text) {
  return text
    .split(/\r?\n/)
    .map(l => l.trim().toLowerCase())
    .filter(l => l !== "" && !l.startsWith("#"));
}

/** `names` in parts of at most CHUNK. */
function chunks(names) {
  const out = [];
  for (let i = 0; i < names.length; i += CHUNK) out.push(names.slice(i, i + CHUNK));
  return out;
}

/** The hold of one name. */
function holdRequest(name, note) {
  if (typeof name !== "string" || !holdable(name)) {
    throw new Error(
      "hold takes a canonical username (lower case, _) or slug (lower case, -, 3-30)",
    );
  }
  const req = { action: "hold", name };
  if (note !== undefined) req.note = note;
  return req;
}

/** The hold of one pattern: a name CONTAINING it is reserved. */
function holdPatternRequest(pattern, note) {
  if (typeof pattern !== "string" || !PATTERN.test(pattern)) {
    throw new Error("--contains takes a pattern of 3-20 lower-case letters and digits");
  }
  const req = { action: "hold-pattern", pattern };
  if (note !== undefined) req.note = note;
  return req;
}

/** The standing grant of every reserved name to the account named `to` now (or its revoke). */
function standingRequest(action, to) {
  if (typeof to !== "string" || !ACCOUNT.test(to)) {
    throw new Error("--to-username is the account's current username");
  }
  return { action, to_username: to };
}

/** The grant of `name` (of `kind`) to the account named `to` now, for `hours`. */
function grantRequest({ name, kind, to, hours }) {
  if (!KINDS.includes(kind)) throw new Error("--kind is username or slug");
  if (typeof name !== "string" || !isCanonical(name, kind)) {
    throw new Error(`grant takes a canonical ${kind}`);
  }
  if (typeof to !== "string" || !ACCOUNT.test(to)) {
    throw new Error("--to-username is the account's current username");
  }
  const h = Number(hours);
  if (!Number.isInteger(h) || h < 1 || h > MAX_HOURS) {
    throw new Error(`--hours is a whole number from 1 to ${MAX_HOURS}`);
  }
  return { action: "grant", name, kind, to_username: to, hours: h };
}

/** The revoke of the grant of `name` (of `kind`). */
function revokeRequest(name, kind) {
  if (!KINDS.includes(kind)) throw new Error("--kind is username or slug");
  if (typeof name !== "string" || !isCanonical(name, kind)) {
    throw new Error(`revoke takes a canonical ${kind}`);
  }
  return { action: "revoke", name, kind };
}

/** The sum of hold-many (or hold-patterns, `keys` without the holders) answers: counts only. */
function sumCounts(
  answers,
  keys = ["held_now", "held_already", "refused", "group_holds", "account_holds"],
) {
  const out = Object.fromEntries(keys.map(k => [k, 0]));
  for (const a of answers) {
    for (const k of keys) {
      if (!Number.isInteger(a[k])) throw new Error(`the function answered no ${k}`);
      out[k] += a[k];
    }
  }
  return out;
}

module.exports = {
  CHUNK,
  MAX_HOURS,
  isCanonical,
  holdable,
  commandWords,
  argumentProblems,
  listFileProblem,
  namesOf,
  chunks,
  holdRequest,
  holdPatternRequest,
  standingRequest,
  grantRequest,
  revokeRequest,
  sumCounts,
};
