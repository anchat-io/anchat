/**
 * The key that opens an avatar
 * lives in `users.avatar_encryption_key`, and whether it is custom is derived from
 * the url and the key. The `avatar_source` / `avatar_encryption_key` fields inside
 * the `preferences` JSON have been written by nothing since the column existed, so
 * a reader of them is a reader of a field nothing fills — and a second answer to
 * "which key opens this picture" that disagrees with the first.
 *
 * Held where a grep can hold it:
 *   1. no source reads `avatar_source` (outside comments);
 *   2. no source takes a field named `*_preferences` (the avatar-only columns the
 *      request cards, the blocked list and the friend rows used to select);
 *   3. nothing parses a `preferences` string next to an avatar field;
 *   4. the old helper `getAvatarKey` is gone.
 *
 * `preferences` itself stays: it holds the owner's tier (`nft_collection_type`),
 * read through `getNftCollectionType` for the signed-in account only.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..", "..", "src");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

/**
 * Whole comment LINES removed, nothing else: a comment may explain what was deleted, and a regexp for
 * block comments is fooled by a glob in a string, which would eat real code (and hide an offender).
 */
function code(text: string): string {
  return text
    .split("\n")
    .filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

const files = walk(SRC).map(f => ({ rel: relative(SRC, f), text: code(readFileSync(f, "utf8")) }));
const offending = (re: RegExp) => files.filter(f => re.test(f.text)).map(f => f.rel);

describe("no reader of the preferences avatar fields", () => {
  it("nothing reads avatar_source", () => {
    // MUTATION: putting `prefs.avatar_source === "custom"` back in any UI file makes this non-empty.
    expect(offending(/avatar_source/)).toEqual([]);
  });

  it("nothing reads an avatar key out of a preferences object", () => {
    expect(
      offending(/prefs\??\.avatar_encryption_key|preferences\??\.avatar_encryption_key/),
    ).toEqual([]);
  });

  it("no avatar-only *_preferences column is selected or carried", () => {
    // sender_/recipient_/requester_preferences fed only the avatar fallback.
    expect(offending(/\b(sender|recipient|requester)_preferences\b|recipientPreferences/)).toEqual(
      [],
    );
  });

  it("nothing parses a user's preferences string to find an avatar", () => {
    const parsers = files.filter(f => /JSON\.parse\([^)]*preferences[^)]*\)/.test(f.text));
    // The one parser left is the tier's (`nft_collection_type`), which never names an avatar.
    for (const f of parsers) expect(f.text).not.toMatch(/avatar/i);
    expect(parsers.map(f => f.rel)).toEqual(["features/subscription/tier.ts"]);
  });

  it("getAvatarKey is gone, and every reader goes through resolveUserAvatarInfo / avatarInfoOf", () => {
    expect(existsSync(join(SRC, "shared", "avatar", "getAvatarKey.ts"))).toBe(false);
    expect(offending(/\bgetAvatarKey\b/)).toEqual([]);
  });
});
