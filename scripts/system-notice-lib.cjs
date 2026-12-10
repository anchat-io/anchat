/**
 * system-notice-lib — the judgement behind scripts/system-notice.mjs: the command line it accepts and the notice it builds. Pure, so it
 * is held by a spec (tests/specs/system-notices.test.ts) without a gateway.
 *
 * The limits are the server's (serverless/oramahost/systemnotices.go), checked
 * here first so a typo is said before anything is sent; the function checks
 * them again and is the authority.
 */

const TITLE_MAX = 80;
const BODY_MAX = 600;
const DEFAULT_DAYS = 14;
const MAX_DAYS = 90;
/** The fixed places in the app a notice's button may open (SystemNoticeActions). */
const TARGETS = ["plans:PREMIUM", "plans:VIP"];
/**
 * A public group opened in the app by its slug: `group:<slug> <label>`
 * (SystemNoticeGroupPrefix). The in-app route a group link opens, never the
 * link: the action names a slug, not an address.
 */
const GROUP_PREFIX = "group:";
/**
 * A new build announced: `update:<build>` (SystemNoticeUpdatePrefix), the build
 * a positive integer of 1-9 digits, no leading zero. The device draws its own
 * update button, and only while it is older: the action names a number, never
 * an address.
 */
const UPDATE_PREFIX = "update:";
const UPDATE_BUILD = /^[1-9][0-9]{0,8}$/;
/** A group button's text, in characters (SystemNoticeLabelMax). */
const LABEL_MAX = 32;
/** A public group's slug (oh.IsValidSlug, src/shared/slug.ts). */
const SLUG = /^[a-z0-9](-?[a-z0-9])*$/;
const TIERS = ["FREE", "PREMIUM", "VIP"];

const COMMANDS = ["count", "publish", "list", "withdraw"];
const VALUED = [
  "--network",
  "--namespace",
  "--to",
  "--title",
  "--body",
  "--open",
  "--label",
  "--days",
  "--id",
];

/** A notice id as the server takes it (oh.IsNoticeID): a UUID in lower case. */
const NOTICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FLAGS = ["--dry-run"];

/** `--to` as the function's audience; throws with the reason when it is not one. */
function audienceOf(to) {
  if (to === "everyone") return { kind: "everyone" };
  if (to === "trial") return { kind: "trial" };
  if (typeof to === "string" && to.startsWith("tier:")) {
    const tier = to.slice(5);
    if (!TIERS.includes(tier)) throw new Error(`--to tier:${tier}: a tier is FREE, PREMIUM or VIP`);
    return { kind: "tier", tier };
  }
  if (typeof to === "string" && to.startsWith("user:")) {
    const username = to.slice(5);
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(username)) {
      throw new Error(`--to user:${username}: not a username`);
    }
    return { kind: "user", username };
  }
  throw new Error("--to is everyone, trial, tier:FREE|PREMIUM|VIP or user:<username>");
}

/** Characters, as the server counts them (runes, not UTF-16 units). */
function length(s) {
  return [...s].length;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;
/** Go's unicode.IsControl: every C0 and C1 control, a line break included. */
// eslint-disable-next-line no-control-regex
const ANY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/**
 * Go's unicode.IsSpace, spelled out: JavaScript's \s differs (it takes U+FEFF,
 * Go does not), and the script must refuse exactly what the server refuses.
 */
const SPACE = /^[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]$/;

/** Go's unicode.Cf: the invisible format characters. */
const FORMAT = /\p{Cf}/u;
/** Go's unicode.Z: every space and separator (U+0020 allowed apart). */
const SEPARATOR = /\p{Z}/u;
/** Go's unicode.L and unicode.N: a label holds at least one. */
const WORDY = /[\p{L}\p{N}]/u;
/**
 * Letters and symbols that draw nothing (the Hangul fillers, the blank Braille
 * pattern; oh.systemNoticeBlankRunes): a button of them reads as blank.
 */
const BLANK = ["\u115f", "\u1160", "\u3164", "\uffa0", "\u2800"];

function isSlug(s) {
  return typeof s === "string" && s.length >= 3 && s.length <= 30 && SLUG.test(s);
}

/**
 * What is wrong with a notice's action ("" when nothing is): the server's
 * SystemNoticeActionProblem, checked here first so a typo is said before
 * anything is sent. One case table holds the two equal
 * (serverless/oramahost/testdata/system_notice_actions.json).
 */
function actionProblem(action) {
  if (action === undefined || action === "" || TARGETS.includes(action)) return "";
  if (typeof action === "string" && action.startsWith(UPDATE_PREFIX)) {
    return UPDATE_BUILD.test(action.slice(UPDATE_PREFIX.length))
      ? ""
      : "update:<build> is a positive whole number (1-9 digits, no leading zero)";
  }
  if (typeof action !== "string" || !action.startsWith(GROUP_PREFIX)) {
    return "a button opens plans:PREMIUM, plans:VIP, update:<build> or group:<slug>: a notice opens a place in the app, never a link";
  }
  const rest = action.slice(GROUP_PREFIX.length);
  const space = rest.indexOf(" ");
  if (space < 0 || !isSlug(rest.slice(0, space))) {
    return "group:<slug> is a public group's slug (3-30: a-z, 0-9, single -)";
  }
  const label = [...rest.slice(space + 1)];
  if (label.length === 0 || label.length > LABEL_MAX) {
    return `--label is 1-${LABEL_MAX} characters`;
  }
  if (label.some(c => ANY_CONTROL.test(c))) return "--label is one line of plain text";
  // The button sits on a card marked "From AnChat", so its text must read as what
  // it is: an invisible format character (Cf: a bidi override or isolate, a
  // zero-width space or joiner) could reorder or hide its words.
  if (label.some(c => FORMAT.test(c))) return "--label holds an invisible format character";
  // For the same reason the one space a label holds is U+0020: another separator
  // (a line or paragraph separator, a no-break or wide space) breaks or stretches
  // the button's words where the operator saw none.
  if (label.some(c => c !== " " && SEPARATOR.test(c)))
    return "--label holds a space other than U+0020";
  if (label.some(c => BLANK.includes(c))) return "--label holds a character that draws nothing";
  // And it says something: a label of only punctuation or symbols is no words.
  if (!label.some(c => WORDY.test(c))) return "--label holds a letter or a digit";
  if (SPACE.test(label[0]) || SPACE.test(label[label.length - 1])) {
    return "--label has no space at either end";
  }
  return "";
}

/**
 * The action a publish sends, from `--open` and `--label`: a group's button
 * says what `--label` says; the fixed places' buttons, and the update button,
 * are the app's own words.
 */
function targetOf(open, label) {
  if (open === undefined) {
    if (label !== undefined) throw new Error("--label goes with --open group:<slug>");
    return undefined;
  }
  if (TARGETS.includes(open)) {
    if (label !== undefined) {
      throw new Error(`--label goes with --open group:<slug>; ${open}'s button is the app's`);
    }
    return open;
  }
  if (typeof open === "string" && open.startsWith(UPDATE_PREFIX)) {
    const problem = actionProblem(open);
    if (problem) throw new Error(`--open ${open}: ${problem}`);
    if (label !== undefined) {
      throw new Error("--label goes with --open group:<slug>; an update's button is the app's");
    }
    return open;
  }
  if (typeof open === "string" && open.startsWith(GROUP_PREFIX)) {
    if (!isSlug(open.slice(GROUP_PREFIX.length))) {
      throw new Error(
        `--open ${open}: group:<slug> is a public group's slug (3-30: a-z, 0-9, single -)`,
      );
    }
    if (label === undefined) throw new Error('--open group:<slug> needs --label "<button text>"');
    const target = `${open} ${label}`;
    const problem = actionProblem(target);
    if (problem) throw new Error(problem);
    return target;
  }
  throw new Error(
    `--open is ${TARGETS.join(", ")}, update:<build> or group:<slug>: a notice opens a place in the app, never a link`,
  );
}

/** What is wrong with a title and a body (an empty list when nothing is). */
function textProblems(title, body) {
  const out = [];
  if (typeof title !== "string" || title.trim() === "") out.push("--title is required");
  else if (length(title) > TITLE_MAX) out.push(`--title is at most ${TITLE_MAX} characters`);
  else if (title.includes("\n") || CONTROL.test(title)) out.push("--title is one line of text");
  if (typeof body !== "string" || body.trim() === "") out.push("--body is required");
  else if (length(body) > BODY_MAX) out.push(`--body is at most ${BODY_MAX} characters`);
  else if (CONTROL.test(body)) out.push("--body holds a control character");
  return out;
}

/** The days a notice lives, from `--days` (DEFAULT_DAYS when absent). */
function daysOf(raw) {
  if (raw === undefined) return DEFAULT_DAYS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_DAYS) {
    throw new Error(`--days is a whole number from 1 to ${MAX_DAYS}`);
  }
  return n;
}

/**
 * The publish request: the notice, its audience and its expiry. `id` is the
 * `--id` of a retry, or drawn by the caller (crypto.randomUUID) for a first
 * run; `nowMs` is the operator's clock.
 */
function publishRequest({ id, to, title, body, open, label, days, nowMs }) {
  if (typeof id !== "string" || !NOTICE_ID.test(id)) {
    throw new Error("--id is the notice id a publish printed (a UUID in lower case)");
  }
  const problems = textProblems(title, body);
  if (problems.length) throw new Error(problems.join("; "));
  const target = targetOf(open, label);
  const req = {
    action: "publish",
    notice_id: id,
    title,
    body,
    expires_at: nowMs + daysOf(days) * 24 * 60 * 60 * 1000,
    audience: audienceOf(to),
  };
  if (target !== undefined) req.target = target;
  return req;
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
  const words = commandWords(argv);
  if (!COMMANDS.includes(words[0])) out.push(`the command is ${COMMANDS.join(", ")}`);
  return out;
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

/** A notice's state at `now`: shown, withdrawn or expired. */
function statusOf(row, now) {
  if (row.withdrawn_at !== null && row.withdrawn_at !== undefined) return "withdrawn";
  if (row.expires_at <= now) return "expired";
  return "shown";
}

module.exports = {
  NOTICE_ID,
  TITLE_MAX,
  BODY_MAX,
  DEFAULT_DAYS,
  MAX_DAYS,
  TARGETS,
  LABEL_MAX,
  actionProblem,
  audienceOf,
  textProblems,
  daysOf,
  publishRequest,
  argumentProblems,
  commandWords,
  statusOf,
};
