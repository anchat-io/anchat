/**
 * group-takedown-lib — the judgement behind scripts/group-takedown.mjs: the command line it accepts and the requests it builds. Pure, so
 * it is held by a spec (tests/specs/group-takedown-script.test.ts) without a
 * gateway. The function checks everything again and is the authority.
 */

const COMMANDS = ["find", "takedown", "list"];
const VALUED = ["--network", "--namespace", "--slug", "--name", "--reason", "--id"];
const FLAGS = ["--dry-run"];

/** The reasons a takedown is made for (stored, never shown to a member). */
const REASONS = ["terms", "illegal", "spam", "impersonation", "other"];
const DEFAULT_REASON = "terms";

/** A takedown id as the server takes it: a UUIDv4 in lower case (it is also the notice's id). */
const TAKEDOWN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A slug as the server matches it, after lower-casing. */
const SLUG = /^[a-z0-9](-?[a-z0-9])*$/;

/** The find request: by a slug (canonicalised) or by a name, one of them. */
function findRequest({ slug, name }) {
  if ((slug === undefined) === (name === undefined)) {
    throw new Error("find takes --slug or --name, one of them");
  }
  if (slug !== undefined) {
    const s = slug.trim().toLowerCase();
    if (s.length < 3 || s.length > 30 || !SLUG.test(s)) {
      throw new Error("--slug is 3-30 letters, digits and single hyphens");
    }
    return { slug: s };
  }
  const n = name.trim();
  if (n === "") throw new Error("--name is required");
  return { name: n };
}

/**
 * The takedown request. `id` is the `--id` of a retry, or drawn by the caller
 * (crypto.randomUUID) for a first run; `reason` defaults to terms.
 */
function takedownRequest({ id, conversationId, reason }) {
  if (typeof id !== "string" || !TAKEDOWN_ID.test(id)) {
    throw new Error("--id is the takedown id a run printed (a UUIDv4 in lower case)");
  }
  if (typeof conversationId !== "string" || conversationId.trim() === "") {
    throw new Error("takedown takes the group's id, as `find` shows it");
  }
  const r = reason === undefined ? DEFAULT_REASON : reason;
  if (!REASONS.includes(r)) throw new Error(`--reason is ${REASONS.join(", ")}`);
  return { action: "takedown", takedown_id: id, conversation_id: conversationId.trim(), reason: r };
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

/** Problems with the command line as a whole: an unknown flag, a flag without its value. */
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

module.exports = {
  REASONS,
  DEFAULT_REASON,
  TAKEDOWN_ID,
  findRequest,
  takedownRequest,
  commandWords,
  argumentProblems,
};
