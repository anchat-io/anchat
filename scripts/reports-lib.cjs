/**
 * reports-lib — the judgement behind scripts/reports.mjs and the review page: the command line, the close request (with the reply to the
 * reporter) and the reviewer requests. Pure, held by
 * tests/specs/suspend-reports-scripts.test.ts. The function checks everything
 * again and is the authority.
 */

const COMMANDS = ["list", "show", "close", "reviewer", "ui"];
const VALUED = ["--network", "--namespace", "--outcome", "--note", "--reply", "--username"];
const FLAGS = ["--open", "--notify"];
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OUTCOMES = ["actioned", "dismissed"];
const NOTE_MAX = 500;
const REPLY_MAX = 300;

/** What the reporter is told for each outcome (the function's own words, shown before sending). */
const REPLIES = {
  actioned: "We reviewed your report and took action. Thank you.",
  dismissed: "We reviewed your report and found no breach of our Terms. Thank you.",
};

function reportIdOf(id) {
  if (typeof id !== "string" || !UUID4.test(id))
    throw new Error("the report's id, as `list` shows it");
  return id;
}

const oneLine = (s, max, name) => {
  if ([...s].length > max || CONTROL.test(s))
    throw new Error(`${name} is one line, at most ${max} characters`);
  return s;
};

/**
 * The close: an outcome, the operator's note (kept, never shown), and with
 * `notify` the reporter told the outcome's fixed text and the optional reply;
 * `reporter` is `{userId, nonce}` as the opened seal names them.
 */
function closeRequest({ reportId, outcome, note, notify, reply, reporter }) {
  if (!OUTCOMES.includes(outcome)) throw new Error(`--outcome is ${OUTCOMES.join(" or ")}`);
  const n = (note ?? "").trim();
  if (n === "") throw new Error("--note is required");
  const r = (reply ?? "").trim();
  if (r !== "" && !notify) throw new Error("--reply goes with --notify");
  // The reporter is read from the OPENED report (its id and nonce), never typed:
  // no row on the server names it, and the function proves it against the row.
  if (
    notify &&
    (!reporter ||
      typeof reporter.userId !== "string" ||
      !/^[0-9a-f]{64}$/.test(reporter.nonce ?? ""))
  ) {
    throw new Error(
      "--notify needs the opened report's reporter (REPORT_KEY_SEED in the environment)",
    );
  }
  return {
    action: "close",
    report_id: reportIdOf(reportId),
    outcome,
    note: oneLine(n, NOTE_MAX, "--note"),
    notify: !!notify,
    ...(r ? { reply_note: oneLine(r, REPLY_MAX, "--reply") } : {}),
    ...(notify ? { reporter_user_id: reporter.userId, reporter_nonce: reporter.nonce } : {}),
  };
}

/** What the reporter will read, for the preview before a close is sent. */
function replyPreview(outcome, reply) {
  const r = (reply ?? "").trim();
  return r ? `${REPLIES[outcome]}\n\n${r}` : REPLIES[outcome];
}

function reviewerRequest(verb, username) {
  if (verb !== "add" && verb !== "remove") throw new Error("reviewer add|remove|list");
  const u = (username ?? "").trim().replace(/^@/, "");
  if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(u))
    throw new Error("--username is a letter followed by letters, digits or underscores");
  return { action: verb === "add" ? "reviewer-add" : "reviewer-remove", username: u };
}

function commandWords(argv) {
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    if (VALUED.includes(argv[i])) i++;
    else if (!argv[i].startsWith("--")) words.push(argv[i]);
  }
  return words;
}

function argumentProblems(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (VALUED.includes(a)) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) out.push(`${a} needs a value`);
      i++;
    } else if (a.startsWith("--") && !FLAGS.includes(a)) out.push(`unknown flag ${a}`);
  }
  if (!COMMANDS.includes(commandWords(argv)[0])) out.push(`the command is ${COMMANDS.join(", ")}`);
  return out;
}

module.exports = {
  OUTCOMES,
  REPLIES,
  REPLY_MAX,
  reportIdOf,
  closeRequest,
  replyPreview,
  reviewerRequest,
  commandWords,
  argumentProblems,
};
