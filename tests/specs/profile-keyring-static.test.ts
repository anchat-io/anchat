/**
 * The keyring's wiring and the retirement of the mailed
 * bundle, held where a grep can hold them:
 *
 *   1. the contacts' keys are never mail: nothing encodes or decodes the old chunked bundle, and the
 *      mail op never reads `listInbound`;
 *   2. every trigger the design names reaches the keyring: the root arriving, `keyring.updated`, a
 *      device admitted, boot, the foreground — and the flusher can send the `keyring.publish` row;
 *   3. a rotation's publisher is built with the keyring, and a stored grant queues the keyring write.
 *
 * A removed line in `CompositionRoot` is a trigger that silently never fires; nothing else would notice.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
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
 * block comments is fooled by a glob in a string (`"**\/*.ts"`), which would eat the lines this spec is about.
 */
function code(text: string): string {
  return text
    .split("\n")
    .filter(line => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

const read = (rel: string) => code(readFileSync(join(SRC, rel), "utf8"));
const files = walk(SRC).map(f => ({ rel: relative(SRC, f), text: code(readFileSync(f, "utf8")) }));

describe("the contacts' keys are not mail", () => {
  it("nothing names the chunked bundle", () => {
    // MUTATION: bringing back `encodeOwnKeysChunks` / `KEYS_PER_CHUNK` anywhere makes this non-empty.
    const offenders = files
      .filter(f =>
        /encodeOwnKeysChunks|decodeOwnKeysChunk|KEYS_PER_CHUNK|OwnKeysBundle/.test(f.text),
      )
      .map(f => f.rel);
    expect(offenders).toEqual([]);
  });

  it("the mail sealer does not read the keys it holds for other accounts", () => {
    expect(read("infrastructure/profile/profileMail.ts")).not.toMatch(/listInbound/);
  });
});

describe("every trigger reaches the keyring", () => {
  const root = read("infrastructure/CompositionRoot.ts");

  it("the keyring exists and the flusher can send its row", () => {
    expect(root).toMatch(/new ProfileKeyring\(/);
    expect(root).toMatch(/publishKeyring:\s*row\s*=>\s*profileKeyring\.publish\(row\)/);
  });

  it("the root arriving reads it", () => {
    expect(root).toMatch(
      /onRootArrived:\s*\(\)\s*=>\s*\{\s*profileKeyring\.request\("root-arrived"\);/,
    );
  });

  it("another device writing it reads it (keyring.updated → KEYRING_UPDATED)", () => {
    expect(root).toMatch(
      /emitter\.on\(KEYRING_UPDATED,\s*\(\)\s*=>\s*profileKeyring\.request\("event"\)\)/,
    );
    expect(read("infrastructure/sync/applyHandlers/settingsBackground.ts")).toMatch(
      /registerHandler\("keyring\.updated"/,
    );
  });

  it("admission, boot and the foreground read it", () => {
    expect(root).toMatch(/profileKeyring\.request\("admitted"\)/);
    expect(root).toMatch(/profileKeyring\.request\("boot"\)/);
    expect(root).toMatch(/profileKeyring\.request\("foreground"\)/);
  });

  it("a stored grant queues the write, and the publisher is built with the keyring", () => {
    expect(root).toMatch(
      /queueKeyring:\s*async tx => \{\s*await profileKeyring\.queuePublish\(tx\);/,
    );
    expect(root).toMatch(/keyring:\s*profileKeyring,/);
  });

  it("the last-read profiles ride it: read from the rows, written by ProfileSync, and a live read queues the write", () => {
    // MUTATION: `apply` dropped (or `listLocal` returning []) — a new device draws "User" for a
    // contact whose door is closed, though the primary read the name.
    expect(root).toMatch(/listOwnSnapshots\(tx, self\)/);
    expect(root).toMatch(
      /apply:\s*\(tx, snapshots\)\s*=>\s*profileSync\.applySnapshots\(tx, snapshots\)/,
    );
    const sync = root.slice(root.indexOf("new ProfileSync("), root.indexOf("new ProfileKeyring("));
    expect(sync).toMatch(
      /queueKeyring:\s*async tx => \{\s*await profileKeyring\.queuePublish\(tx\);/,
    );
  });

  it("the keyring's job is torn down with the others (its trigger is unwired at shutdown)", () => {
    expect(root).toMatch(/keyringUpdated:\s*unwireKeyringUpdated/);
  });
});
