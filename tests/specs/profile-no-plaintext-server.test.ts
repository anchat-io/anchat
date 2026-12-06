/**
 * The server holds no plaintext profile
 * and no function can publish one.
 *
 * Read from the SOURCE, like `invocable-by` and `account-live-gate`: a function
 * that forgets the rule fails here before it ships. Two rules, each the shape of
 * a failure the sweep found:
 *
 *   1. NOTHING NAMES THE SHARED PROFILE TOPIC. `users/global` carried every
 *      profile edit to every signed-in socket. Its publishers, its three
 *      authorisations and its backfill seed are gone; a code string that names
 *      it again re-opens the channel. Comments that explain the removal are
 *      fine, so comments are stripped first.
 *   2. NO STATEMENT ON `users` NAMES A COLUMN THE CUT DROPPED (migration 0169):
 *      username, display_name, bio, profile_picture_url, avatar_encryption_key,
 *      server_seq. And the three flags — ghost_trail_enabled,
 *      screenshot_block_enabled, calls_disabled_global — are read from
 *      `user_settings`, never from `users`.
 *      `pnpm db:lint:server` catches a column the schema lacks; this catches the
 *      mixed statement a join makes valid and a reader makes wrong.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const SERVERLESS = join(__dirname, "..", "..", "serverless");

/** Every non-test Go source under serverless/, with the directory it belongs to. */
function goSources(): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "migrations") continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith(".go") && !name.endsWith("_test.go")) {
        out.push({ path: p.slice(SERVERLESS.length + 1), text: readFileSync(p, "utf8") });
      }
    }
  };
  walk(SERVERLESS);
  return out;
}

/**
 * Splits a Go source into its code (comments blanked, line structure kept) and
 * its raw-string literals. A tokenizer, not a regex: `//` appears inside SQL
 * strings (`'ipfs://'`) and must not start a comment there.
 */
export function tokenize(src: string): { code: string; raws: string[] } {
  let code = "";
  const raws: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") code += "\n";
        i++;
      }
      i += 2;
    } else if (c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== "`") j++;
      const body = src.slice(i + 1, j);
      raws.push(body);
      code += "`" + body + "`";
      i = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      code += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== "'") j += src[j] === "\\" ? 2 : 1;
      code += src.slice(i, j + 1);
      i = j + 1;
    } else {
      code += c;
      i++;
    }
  }
  return { code, raws };
}

const SHARED_TOPIC = "users/global";
const DROPPED = /\b(username|display_name|bio|profile_picture_url|avatar_encryption_key)\b/i;
const FLAGS = /\b(ghost_trail_enabled|screenshot_block_enabled|calls_disabled_global)\b/;
/** A statement that reads or writes the `users` table (not `users_next`, not another table's `users` prefix). */
const ON_USERS = /\b(FROM|JOIN|UPDATE|INTO)\s+users\b(?!_)/i;

/** The offences one source's SQL commits. Exported shape: [reason, snippet]. */
export function sqlOffences(raws: string[]): string[] {
  const out: string[] = [];
  for (const sql of raws) {
    if (!ON_USERS.test(sql)) continue;
    const oneLine = sql.replace(/\s+/g, " ").trim();
    const dropped = DROPPED.exec(sql);
    if (dropped) out.push(`names the dropped column ${dropped[1]}: ${oneLine.slice(0, 100)}`);
    // A bare `server_seq` of a `users` update/insert — the profile topic's seq the cut dropped.
    if (/\bUPDATE\s+users\b(?!_)[^;]*\bserver_seq\b/i.test(sql)) {
      out.push(`writes the dropped users.server_seq: ${oneLine.slice(0, 100)}`);
    }
    const flag = FLAGS.exec(sql);
    if (flag && !/\buser_settings\b/.test(sql)) {
      out.push(`reads the flag ${flag[1]} from users, not user_settings: ${oneLine.slice(0, 100)}`);
    }
  }
  return out;
}

describe("the server holds no plaintext profile", () => {
  const sources = goSources();

  it("finds the sources it judges (a spec that scans nothing passes everything)", () => {
    expect(sources.length).toBeGreaterThan(100);
    expect(sources.some(s => s.path === "oramahost/jobs.go")).toBe(true);
    expect(sources.some(s => s.path === "sync-backfill/function.go")).toBe(true);
  });

  it("no code names the shared profile topic (comments that explain its removal do not count)", () => {
    const offenders = sources
      .filter(s => tokenize(s.text).code.includes(SHARED_TOPIC))
      .map(s => s.path);
    // MUTATION: a topic string back in sync-deltas or TopicAccess.
    expect(offenders).toEqual([]);
  });

  it("no statement on users names a dropped column or reads a flag from users", () => {
    const offenders = sources.flatMap(s =>
      sqlOffences(tokenize(s.text).raws).map(o => `${s.path}: ${o}`),
    );
    // MUTATION: `SELECT display_name FROM users` back in a push handler.
    expect(offenders).toEqual([]);
  });

  describe("the checks themselves", () => {
    it("a comment naming the topic is not code; a string naming it is", () => {
      expect(tokenize(`// users/global\nx := 1`).code).not.toContain(SHARED_TOPIC);
      expect(tokenize(`/* users/global */ x := 1`).code).not.toContain(SHARED_TOPIC);
      expect(tokenize('topic := "users/global"').code).toContain(SHARED_TOPIC);
      // `//` inside a SQL string starts no comment, so what follows it is still read.
      expect(tokenize("q := `SELECT 'ipfs://' || cid, display_name FROM users`").raws[0]).toContain(
        "display_name",
      );
    });

    it("flags a dropped column, a users flag and a profile seq write; passes the user_settings flag", () => {
      expect(sqlOffences(["SELECT display_name FROM users WHERE user_id = ?"])).toHaveLength(1);
      expect(sqlOffences(["SELECT username FROM users u"])).toHaveLength(1);
      expect(sqlOffences(["SELECT ghost_trail_enabled FROM users WHERE user_id = ?"])).toHaveLength(
        1,
      );
      expect(
        sqlOffences(["UPDATE users SET preferences = ?, server_seq = 3 WHERE user_id = ?"]),
      ).toHaveLength(1);
      expect(
        sqlOffences(["SELECT ghost_trail_enabled FROM user_settings WHERE user_id = ?"]),
      ).toEqual([]);
      expect(sqlOffences(["SELECT username_tag FROM users WHERE user_id = ?"])).toEqual([]);
      expect(sqlOffences(["SELECT display_name FROM device_join_requests"])).toEqual([]);
    });
  });
});
