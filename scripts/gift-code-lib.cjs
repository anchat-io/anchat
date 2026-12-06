/**
 * gift-code-lib — what a gift code is, and the judgement
 * behind scripts/gift-codes.mjs. Pure, so it is held by a spec
 * (tests/specs/gift-codes-script.test.ts) without a gateway.
 *
 * A CODE is 80 random bits written as 16 characters of Crockford base32 (the
 * alphabet without I, L, O, U), shown in groups of four: `XXXX-XXXX-XXXX-XXXX`.
 * Entry is case-insensitive and ignores separators; the look-alikes O, I and L are
 * read as 0, 1 and 1 (Crockford's own rule). Its CANONICAL form is the 16
 * characters in upper case with no separators, and the server holds only the
 * SHA-256 hex of that form. The app has the same canonicalisation
 * (src/shared/giftCode.ts); tests/vectors/gift-code.json holds both to it, and to
 * the server's check (serverless/subscription-gift-redeem).
 *
 * The code is drawn here, on the operator's machine, from `crypto.randomBytes`
 * (the caller passes the bytes in: this file draws nothing itself).
 */
const { createHash } = require("node:crypto");

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 16;
const CODE_BYTES = 10; // 80 bits = 16 characters of 5 bits, with nothing left over

/** The canonical code the 10 bytes spell. */
function codeFromBytes(bytes) {
  if (!bytes || bytes.length !== CODE_BYTES) {
    throw new Error(`a code is drawn from exactly ${CODE_BYTES} random bytes`);
  }
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let out = "";
  for (let i = CODE_LENGTH - 1; i >= 0; i--) out += ALPHABET[Number((bits >> BigInt(i * 5)) & 31n)];
  return out;
}

/** What a person typed, as a canonical code; null when it is not one. */
function canonicalize(input) {
  if (typeof input !== "string") return null;
  const c = input.replace(/[\s-]/g, "").toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1");
  if (c.length !== CODE_LENGTH) return null;
  for (const ch of c) if (!ALPHABET.includes(ch)) return null;
  return c;
}

/** `XXXX-XXXX-XXXX-XXXX`. */
function format(canonical) {
  return canonical.match(/.{4}/g).join("-");
}

/** The SHA-256 hex of a canonical code: the only thing the server holds of it. */
function hashOf(canonical) {
  return createHash("sha256").update(canonical).digest("hex");
}

const HASH = /^[0-9a-f]{64}$/;

/** A code (any spelling) or a hash, as a hash; null when it is neither. */
function hashFromArgument(arg) {
  if (HASH.test(arg)) return arg;
  const c = canonicalize(arg);
  return c === null ? null : hashOf(c);
}

const PERIODS = ["1mo", "6mo", "1yr"];
const TIERS = ["PREMIUM", "VIP"];
const COMMANDS = ["create", "list", "revoke", "redemptions"];
const VALUED = [
  "--network",
  "--namespace",
  "--tier",
  "--period",
  "--uses",
  "--expires-days",
  "--note",
];
const BARE = ["--dry-run"];
// The flags each command takes beyond the target and --dry-run.
const TAKES = {
  create: ["--tier", "--period", "--uses", "--expires-days", "--note"],
  list: [],
  revoke: [],
  redemptions: [],
};
const DEFAULT_USES = 1;
const DEFAULT_EXPIRES_DAYS = 90;
const MAX_USES = 10000;
const MAX_EXPIRES_DAYS = 1095;
const MAX_NOTE = 200;

/** Why this command line is refused, one sentence each; empty when it is not. */
function argumentProblems(argv) {
  const problems = [];
  const positional = [];
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (BARE.includes(a)) {
      flags.set(a, true);
      continue;
    }
    if (VALUED.includes(a)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        problems.push(`${a} needs a value`);
        continue;
      }
      flags.set(a, value);
      i++;
      continue;
    }
    if (a.startsWith("--")) {
      problems.push(`unknown argument ${a}`);
      continue;
    }
    positional.push(a);
  }
  const [command, ...rest] = positional;
  if (command === undefined) {
    problems.push(`name a command: ${COMMANDS.join(", ")}`);
    return problems;
  }
  if (!COMMANDS.includes(command)) {
    problems.push(`unknown command ${command}: ${COMMANDS.join(", ")}`);
    return problems;
  }
  for (const flag of ["--tier", "--period", "--uses", "--expires-days", "--note"]) {
    if (flags.has(flag) && !TAKES[command].includes(flag)) {
      problems.push(`${command} takes no ${flag}`);
    }
  }
  if (flags.has("--dry-run") && (command === "list" || command === "redemptions")) {
    problems.push(`${command} changes nothing: --dry-run does not apply`);
  }
  if (command === "create") {
    if (rest.length > 0) problems.push(`create takes no argument but flags, not ${rest[0]}`);
    if (!flags.has("--tier")) problems.push("create needs --tier PREMIUM|VIP");
    else if (!TIERS.includes(flags.get("--tier"))) {
      problems.push(`--tier is PREMIUM or VIP, not ${flags.get("--tier")}`);
    }
    if (!flags.has("--period")) problems.push("create needs --period 1mo|6mo|1yr");
    else if (!PERIODS.includes(flags.get("--period"))) {
      problems.push(`--period is 1mo, 6mo or 1yr, not ${flags.get("--period")}`);
    }
    if (flags.has("--uses") && !wholeBetween(flags.get("--uses"), 1, MAX_USES)) {
      problems.push(`--uses is a whole number from 1 to ${MAX_USES}, not ${flags.get("--uses")}`);
    }
    if (
      flags.has("--expires-days") &&
      !wholeBetween(flags.get("--expires-days"), 1, MAX_EXPIRES_DAYS)
    ) {
      problems.push(
        `--expires-days is a whole number from 1 to ${MAX_EXPIRES_DAYS}, not ${flags.get("--expires-days")}`,
      );
    }
    if (flags.has("--note") && flags.get("--note").length > MAX_NOTE) {
      problems.push(`--note is at most ${MAX_NOTE} characters`);
    }
  } else if (command === "list") {
    if (rest.length > 0) problems.push(`list takes no argument, not ${rest[0]}`);
  } else {
    if (rest.length === 0) problems.push(`${command} needs the code or its hash`);
    else if (rest.length > 1) {
      problems.push(`${command} takes one code or hash, not ${rest.length}`);
    } else if (hashFromArgument(rest[0]) === null) {
      problems.push(`${command}: the argument is neither a gift code nor a SHA-256 hash`);
    }
  }
  return problems;
}

/**
 * What a code is now, as the server will treat it: the order the redemption
 * names its refusals in (revoked, expired, used up), else live.
 */
function statusOf(row, nowMs) {
  if (row.revoked_at !== null && row.revoked_at !== undefined) return "revoked";
  if (row.expires_at <= nowMs) return "expired";
  if (row.redeemed_count >= row.max_redemptions) return "used up";
  return "live";
}

function wholeBetween(text, lo, hi) {
  return /^\d+$/.test(text) && Number(text) >= lo && Number(text) <= hi;
}

module.exports = {
  ALPHABET,
  CODE_BYTES,
  DEFAULT_USES,
  DEFAULT_EXPIRES_DAYS,
  codeFromBytes,
  canonicalize,
  format,
  hashOf,
  hashFromArgument,
  argumentProblems,
  statusOf,
  MAX_NOTE,
};
