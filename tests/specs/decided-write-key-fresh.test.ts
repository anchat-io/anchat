/**
 * A write the server JUDGES by base_seq is keyed on the decision, never on an
 * entity both devices hold.
 *
 * The server answers a request whose record stands from that record, before it
 * asks `Decide` anything (oramahost/clientwrite.go `BeginWrite`). Two devices
 * of one account that undo the same mute, pin or reaction, each keying the
 * write on that thing's id, send byte-equal requests when they read the topic
 * to the same seq: the second is answered `ok` from the first's record, never
 * judged, and the client logs `outbox.synced` where it owed `outbox.stale_write`.
 *
 * The list of judged ops is derived from serverless/*\/function.go (the ones
 * that call `oh.Decide`, named by their `BeginWrite`), and every use case that
 * enqueues one is read: its `idempotency_key` must carry a fresh id per
 * decision (`generateUUID()` or `mintVersionId()`, directly or through a variable it was assigned
 * to). The behaviour itself is unmute-two-devices-stale.test.ts.
 *
 * RULE FOR THIS FILE: every assertion traces to that.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";

const ROOT = resolve(__dirname, "..", "..");

/** Ops whose key is not made here, and why. Empty unless a reason is written. */
const ALLOWED: Record<string, string> = {
  "user-settings.rotate-stealth-code":
    "the key is the caller's `idempotencyKey`, minted once per rotation by the settings flow (settings/index.ts), not an entity's id",
};

function judgedOps(): string[] {
  const ops: string[] = [];
  for (const d of readdirSync(resolve(ROOT, "serverless"))) {
    const file = resolve(ROOT, "serverless", d, "function.go");
    if (!existsSync(file)) continue;
    const src = readFileSync(file, "utf8");
    if (!/oh\.Decide\(/.test(src)) continue;
    const op = /oh\.BeginWrite\(\s*"([^"]+)"/.exec(src)?.[1];
    if (!op) throw new Error(`${d} judges a write but names no BeginWrite op`);
    ops.push(op);
  }
  return ops;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory()
      ? sourceFiles(join(dir, e.name))
      : /\.tsx?$/.test(e.name)
        ? [join(dir, e.name)]
        : [],
  );
}

interface Site {
  op: string;
  file: string;
  key: string;
  fresh: boolean;
}

function sitesOf(ops: string[]): Site[] {
  const sites: Site[] = [];
  for (const file of sourceFiles(resolve(ROOT, "src", "core"))) {
    const src = readFileSync(file, "utf8");
    // A name assigned from generateUUID() in this file is a fresh id.
    const minted = new Set(
      [...src.matchAll(/(?:const|let)\s+(\w+)\s*=\s*(?:generateUUID|mintVersionId)\(\)/g)].map(
        m => m[1],
      ),
    );
    for (const op of ops) {
      for (const m of src.matchAll(new RegExp(`op:[^\\n]*"${op.replace(/[.-]/g, "\\$&")}"`, "g"))) {
        const after = src.slice(m.index!, m.index! + 900);
        const key = /idempotency_key:\s*([^\n]+?),?\n/.exec(after)?.[1] ?? "";
        const names = [
          ...[...key.matchAll(/\$\{([^}]+)\}|^(\w+)$/g)].flatMap(k => [k[1] ?? k[2]]),
          // A key built by a helper is fresh when a minted name is among its
          // arguments (`editIdempotencyKey(messageId, versionId)`).
          ...[...key.matchAll(/\w+\(([^)]*)\)/g)].flatMap(k => k[1].split(",")),
        ];
        const fresh =
          /(?:generateUUID|mintVersionId)\(\)/.test(key) ||
          names.some(n => n !== undefined && minted.has(n.trim()));
        sites.push({ op, file: file.replace(`${ROOT}/`, ""), key, fresh });
      }
    }
  }
  return sites;
}

describe("a judged write's request key names the decision", () => {
  const ops = judgedOps();
  const sites = sitesOf(ops);

  it("the list is derived from the functions, and is not empty", () => {
    // Thirteen since the mutes, pins and person blocks became account
    // records; the bound only says the derivation found them.
    expect(ops.length).toBeGreaterThan(10);
    expect(ops).toEqual(expect.arrayContaining(["reaction.remove"]));
  });

  it("every judged op is enqueued by a use case this file read, or says why not", () => {
    const seen = new Set(sites.map(s => s.op));
    expect(ops.filter(o => !seen.has(o) && !(o in ALLOWED))).toEqual([]);
  });

  it("every enqueue of one carries a fresh id per decision, never a bare entity id", () => {
    // MUTATION: `idempotency_key: existing.mute_id` (and pin_id, reaction_id) —
    // the key two devices of one account share.
    const bare = sites
      .filter(s => !s.fresh && !(s.op in ALLOWED))
      .map(s => `${s.op} in ${s.file}: ${s.key}`);
    expect(bare).toEqual([]);
  });

  it("the allowlist says why, and names only judged ops", () => {
    for (const [op, why] of Object.entries(ALLOWED)) {
      expect(ops).toContain(op);
      expect(why.length).toBeGreaterThan(20);
    }
  });
});
