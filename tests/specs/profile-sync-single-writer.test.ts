/**
 * Nothing outside ProfileSync's writer puts a
 * PEER's profile columns on the local `users` row — and nothing names the
 * retired channels (`users/global`, `user_profiles`, the sparse `user.updated`
 * profile update).
 *
 * It was the several writers — a bundle on every handshake event, a search
 * cache, a sparse event, each with its own idea of which copy was newer — that
 * made "whose version is this" unanswerable. The
 * end state is one writer behind the reader rule, and a source scan is what
 * keeps a seventh from appearing by accident: it fails on any statement in
 * `src/` that sets a profile column of `users` outside the files below, each
 * of which writes the SIGNED-IN account's OWN row.
 *
 * Mutation-checked: a copy of the scan over a source that adds one such
 * statement (see MUTATION below) reports it.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..", "..", "src");

/** The columns a profile is made of (migration 0170). */
const PROFILE_COLUMN = new RegExp(
  "\\b(username|display_name|bio|profile_picture_url|avatar_encryption_key|" +
    "ghost_trail_enabled|screenshot_block_enabled)\\b",
);

/**
 * The files allowed to set them, and why. Each writes either the one writer's
 * peer row or the signed-in account's OWN row.
 */
const ALLOWED: Readonly<Record<string, string>> = {
  "infrastructure/profile/profileRows.ts":
    "THE writer: ProfileSync's apply, after the whole reader rule",
  "data/repositories/UserRepositories.ts":
    "updateLocal: the owner's own edit (settings use cases) and the stub it makes for a row not yet there",
  "features/auth/hooks/useAuthFlow.ts": "the signup's own seed and finalize of THIS account's row",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

/** The profile columns a statement sets: an INSERT's column list, an UPDATE's SET list. */
export function profileColumnsSet(source: string): string[] {
  const found: string[] = [];
  const insert = /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+users\b([\s\S]*?)VALUES/gi;
  for (const m of source.matchAll(insert))
    found.push(...(m[1].match(new RegExp(PROFILE_COLUMN, "g")) ?? []));
  const update = /UPDATE\s+users\s+SET\b([\s\S]*?)(?:\bWHERE\b|`|")/gi;
  for (const m of source.matchAll(update))
    found.push(...(m[1].match(new RegExp(PROFILE_COLUMN, "g")) ?? []));
  return found;
}

describe("one writer of a peer's profile columns", () => {
  const files = walk(SRC);

  it("the scan sees the writer and the files it allows (it is not scanning nothing)", () => {
    const rel = new Set(files.map(f => relative(SRC, f)));
    for (const allowed of Object.keys(ALLOWED)) expect(rel.has(allowed)).toBe(true);
    expect(
      profileColumnsSet(readFileSync(join(SRC, "infrastructure/profile/profileRows.ts"), "utf8"))
        .length,
    ).toBeGreaterThan(0);
  });

  it("no other module sets a profile column of the local users row", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const rel = relative(SRC, file);
      if (ALLOWED[rel]) continue;
      const cols = profileColumnsSet(readFileSync(file, "utf8"));
      if (cols.length > 0) offenders.push(`${rel}: ${[...new Set(cols)].join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });

  it("MUTATION: a statement that writes a name from anywhere else is reported", () => {
    expect(
      profileColumnsSet("tx.execute(`UPDATE users SET display_name = ? WHERE user_id = ?`)"),
    ).toEqual(["display_name"]);
    expect(
      profileColumnsSet(
        "tx.execute(`INSERT OR REPLACE INTO users (user_id, username) VALUES (?, ?)`)",
      ),
    ).toEqual(["username"]);
    // A column in a WHERE is a read, not a write.
    expect(
      profileColumnsSet(
        "tx.execute(`UPDATE users SET handle_verified_for = ? WHERE username = ?`)",
      ),
    ).toEqual([]);
  });

  it("the retired broadcast has no name left in the client: users/global, user_profiles, the sparse update", () => {
    const retired = [
      /users\/global/,
      /user_profiles/,
      /applySparseUpdate/,
      /upsertProfileFromSync/,
      /cacheSearchResult/,
    ];
    const hits: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8")
        // The prose that records why they are gone is not a use of them.
        .split("\n")
        .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
        .join("\n");
      for (const re of retired) if (re.test(text)) hits.push(`${relative(SRC, file)}: ${re}`);
    }
    expect(hits).toEqual([]);
  });

  it("every call of the owner's edit is for the owner: only the settings use cases and the own avatar's call updateLocal on users", () => {
    const callers: string[] = [];
    for (const file of files) {
      const rel = relative(SRC, file);
      if (rel === "data/repositories/UserRepositories.ts") continue;
      if (/\buserRepo\.updateLocal\(/.test(readFileSync(file, "utf8"))) callers.push(rel);
    }
    expect(callers.sort()).toEqual([
      "core/use-cases/profile/ownAvatar.ts",
      "core/use-cases/settings/index.ts",
    ]);
  });
});
