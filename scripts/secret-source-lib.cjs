/**
 * secret-source-lib — where scripts/secrets-sync.mjs and scripts/env-pull.mjs
 * read their values from, named on the command line, exactly one of:
 *
 *   --from-file <path>                  a dotenv file the operator keeps OUTSIDE
 *                                       this repository (`pnpm secrets:generate`
 *                                       writes one);
 *   --from infisical:<env>              an Infisical environment, read with the
 *     --infisical-project <id>          Infisical CLI; the project is named on the
 *     (or INFISICAL_PROJECT_ID)         command line or in the environment, never
 *                                       defaulted.
 *
 * Pure: the gatherer is scripts/secret-source.mjs. Tested by
 * tests/specs/secret-source.test.ts. Nothing here returns or throws a value:
 * errors name a line and a name, never what is on it.
 */

const { isAbsolute, relative, sep } = require("node:path");

/** The Infisical folder each reader's values live in. */
const INFISICAL_FOLDERS = {
  functions: "/functions",
  app: "/app",
  android: "/android",
};

const USAGE =
  "--from-file <path> (a dotenv file kept outside the repository) or " +
  "--from infisical:<env> with --infisical-project <id> (or INFISICAL_PROJECT_ID)";

const ENV_SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** The value after `name`, or undefined when absent; a flag in its place is an error. */
function optionValue(argv, name) {
  const at = argv.indexOf(name);
  if (at < 0) return undefined;
  if (argv.indexOf(name, at + 1) >= 0) throw new Error(`${name} is given twice`);
  const v = argv[at + 1];
  if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`${name} needs a value`);
  return v;
}

/**
 * The source the command line names: `{ kind: "file", path }` or
 * `{ kind: "infisical", env, project }`. Throws, naming both options, when it
 * names none, both, or one half-way.
 */
function parseSource(argv, env) {
  const file = optionValue(argv, "--from-file");
  const from = optionValue(argv, "--from");
  const projectArg = optionValue(argv, "--infisical-project");
  if (file !== undefined && from !== undefined) {
    throw new Error(`one source only: ${USAGE}`);
  }
  if (file !== undefined) {
    if (projectArg !== undefined) {
      throw new Error("--infisical-project goes with --from infisical:<env>, not --from-file");
    }
    return { kind: "file", path: file };
  }
  if (from !== undefined) {
    const m = /^infisical:(.*)$/.exec(from);
    if (!m) throw new Error(`--from takes infisical:<env>; a file is --from-file. ${USAGE}`);
    if (!ENV_SLUG.test(m[1])) throw new Error("--from infisical:<env> needs an environment slug");
    const project = projectArg ?? env.INFISICAL_PROJECT_ID;
    if (project === undefined || project === "") {
      throw new Error(
        "--from infisical:<env> needs the project: --infisical-project <id> or INFISICAL_PROJECT_ID",
      );
    }
    if (!PROJECT_ID.test(project)) throw new Error("the Infisical project id is not an id");
    return { kind: "infisical", env: m[1], project };
  }
  if (projectArg !== undefined) {
    throw new Error(`--infisical-project without --from infisical:<env>. ${USAGE}`);
  }
  throw new Error(`a source is required: ${USAGE}`);
}

/**
 * Whether `path` lies in `root` (both already resolved through symlinks): a
 * secrets file in the working tree is one `git add` away from being published.
 */
function isInside(root, path) {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

const NAME = /^([A-Z][A-Z0-9_]*)=(.*)$/;

/**
 * A dotenv file → Map name → value. What it reads:
 *
 *   # a comment, and blank lines
 *   NAME=value             unquoted: the rest of the line, trailing spaces cut;
 *                          a `#` or a quote in it is refused (quote the value)
 *   NAME=                  an empty value
 *   NAME="value"           double quotes: \n, \" and \\ escapes, and real line
 *                          breaks (a PEM key, a JSON file) until the closing quote
 *   NAME='value'           single quotes: literal, line breaks kept
 *
 * Anything else, and a name given twice, is an error naming the line (and the
 * name), never the value.
 */
function parseDotenv(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out = new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const at = i + 1;
    if (/^\s*(#.*)?$/.test(line)) continue;
    const m = NAME.exec(line);
    if (!m)
      throw new Error(`line ${at} is not NAME=value (an upper-case name, no spaces around =)`);
    const name = m[1];
    if (out.has(name)) throw new Error(`${name} is given twice (line ${at})`);
    const rest = m[2];
    const quote = rest[0];
    if (quote === '"' || quote === "'") {
      let value = "";
      let body = rest.slice(1);
      let j = i;
      for (;;) {
        let k = 0;
        let closed = -1;
        for (; k < body.length; k++) {
          const c = body[k];
          if (quote === '"' && c === "\\") {
            const e = body[k + 1];
            if (e === "n") value += "\n";
            else if (e === '"' || e === "\\") value += e;
            else throw new Error(`${name}: an escape other than \\n, \\" or \\\\ (line ${j + 1})`);
            k++;
          } else if (c === quote) {
            closed = k;
            break;
          } else value += c;
        }
        if (closed >= 0) {
          if (!/^\s*$/.test(body.slice(closed + 1))) {
            throw new Error(`${name}: text after the closing quote (line ${j + 1})`);
          }
          break;
        }
        j++;
        if (j >= lines.length)
          throw new Error(`${name}: the quote opened on line ${at} is never closed`);
        value += "\n";
        body = lines[j];
      }
      i = j;
      out.set(name, value);
    } else {
      const value = rest.replace(/\s+$/, "");
      if (/^\s/.test(value)) {
        throw new Error(`${name}: a space after = (line ${at}); quote the value if it is meant`);
      }
      if (/[#"']/.test(value)) {
        throw new Error(
          `${name}: an unquoted value with # or a quote in it (line ${at}); quote it`,
        );
      }
      out.set(name, value);
    }
  }
  return out;
}

module.exports = { INFISICAL_FOLDERS, USAGE, parseSource, isInside, parseDotenv };
