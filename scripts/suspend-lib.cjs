/**
 * suspend-lib — the judgement behind scripts/suspend.mjs:
 * the command line it accepts and the requests it builds. Pure, held by
 * tests/specs/suspend-reports-scripts.test.ts. The function checks everything
 * again and is the authority.
 */

const COMMANDS = ["find", "suspend", "lift", "list"];
const VALUED = [
  "--network",
  "--namespace",
  "--username",
  "--user-id",
  "--reason",
  "--days",
  "--report",
  "--note",
  "--id",
];
const FLAGS = ["--dry-run"];

/** The reasons, one list with the report kinds (oh.ReportKinds). */
const REASONS = [
  "spam",
  "impersonation",
  "asks_for_words",
  "scam",
  "harassment",
  "illegal",
  "other",
];
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const NOTE_MAX = 500;

/** The account: by --username or --user-id, one of them. */
function accountOf({ username, userId }) {
  if ((username === undefined) === (userId === undefined)) {
    throw new Error("name the account with --username or --user-id, one of them");
  }
  if (username !== undefined) {
    const u = username.trim().replace(/^@/, "");
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(u))
      throw new Error("--username is a letter followed by letters, digits or underscores");
    return { username: u };
  }
  if (!userId || userId.length > 64) throw new Error("--user-id is an account id");
  return { user_id: userId };
}

function noteOf(note) {
  const n = (note ?? "").trim();
  if (n === "") throw new Error("--note is required: the action is logged with it");
  if ([...n].length > NOTE_MAX || CONTROL.test(n))
    throw new Error(`--note is one line, at most ${NOTE_MAX} characters`);
  return n;
}

function idOf(id) {
  if (typeof id !== "string" || !UUID4.test(id))
    throw new Error("--id is the action id a run printed (a UUIDv4 in lower case)");
  return id;
}

function suspendRequest({ id, username, userId, reason, days, report, note }) {
  if (!REASONS.includes(reason)) throw new Error(`--reason is ${REASONS.join(", ")}`);
  let d = 0;
  if (days !== undefined) {
    d = Number(days);
    if (!Number.isInteger(d) || d < 1 || d > 365)
      throw new Error("--days is 1-365 (none: until lifted)");
  }
  if (report !== undefined && !UUID4.test(report)) throw new Error("--report is a report's id");
  return {
    action: "suspend",
    action_id: idOf(id),
    ...accountOf({ username, userId }),
    reason,
    ...(d ? { days: d } : {}),
    ...(report ? { report_id: report } : {}),
    note: noteOf(note),
  };
}

function liftRequest({ id, username, userId, note }) {
  return {
    action: "lift",
    action_id: idOf(id),
    ...accountOf({ username, userId }),
    note: noteOf(note),
  };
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
  REASONS,
  accountOf,
  suspendRequest,
  liftRequest,
  commandWords,
  argumentProblems,
};
