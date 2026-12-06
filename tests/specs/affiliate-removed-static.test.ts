/**
 * The affiliate programme is removed ENTIRELY: no screen, no route,
 * no function, no op, no column, no
 * word. A static rule, held where a grep can hold it — the programme touched the
 * client, the router, the payment functions and the user row, and a leftover in
 * any of them is a reader of something nothing fills.
 *
 * The word may stay in MIGRATIONS (history is not code; since the baseline squash
 * the baselines no longer hold the tables 0173 dropped, and their headers may
 * say so) and in docs/. Nothing else, and no allowlist: a file that needs the
 * word is a decision, and it is made by editing this spec.
 *
 * Compiled artefacts (`function.wasm`, a Go test binary) are not read: only
 * files that are text. `serverless/migrate/migrations` is the staged COPY of
 * db/migrations that `pnpm db:stage:server` writes, so it is migrations too.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const WORD = /affiliate/i;

/** The roots scanned, and the directories under them that are migrations. */
const ROOTS = ["src", "serverless"];
const MIGRATION_DIRS = [join("serverless", "migrate", "migrations")];
/**
 * Legal texts, not code: the BSL's own wording ("its affiliated entities") is
 * the licence verbatim and may not be edited.
 */
const LICENCE_TEXTS = [join("serverless", "LICENSE")];

function isText(full: string): boolean {
  const fd = readFileSync(full).subarray(0, 4096);
  return !fd.includes(0);
}

export function scan(roots: string[], rootDir: string = ROOT): string[] {
  const hits: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue;
      const full = join(dir, name);
      const rel = relative(rootDir, full);
      if (MIGRATION_DIRS.includes(rel) || LICENCE_TEXTS.includes(rel)) continue;
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      // The NAME of a file is part of the programme too (affiliate.tsx).
      if (WORD.test(name)) {
        hits.push(rel);
        continue;
      }
      if (!isText(full)) continue;
      if (WORD.test(readFileSync(full, "utf8"))) hits.push(rel);
    }
  };
  for (const r of roots) walk(join(rootDir, r));
  return hits.sort();
}

describe("the affiliate programme is gone (payments Q3)", () => {
  it("the word appears in no file of src/ or serverless/ (outside migrations)", () => {
    // MUTATION: a comment, a column, a route or a file named for it, anywhere under those two trees.
    expect(scan(ROOTS)).toEqual([]);
  });

  it("the three functions and the Referrals routes do not exist", () => {
    for (const fn of ["affiliate-summary", "affiliate-admin-summary", "affiliate-record-payout"]) {
      expect(() => statSync(join(ROOT, "serverless", fn))).toThrow();
    }
    for (const route of ["affiliate.tsx", "affiliate-admin.tsx"]) {
      expect(() => statSync(join(ROOT, "src", "app", "settings", route))).toThrow();
    }
    expect(() => statSync(join(ROOT, "src", "features", "affiliate"))).toThrow();
  });

  it("the schema holds none of it: no table, no column (0173's drops, in the baselines)", () => {
    for (const file of ["db/schema.local.sql", "db/schema.server.sql"]) {
      const statements = readFileSync(join(ROOT, file), "utf8").replace(/^\s*--.*$/gm, "");
      // MUTATION: affiliate_earnings, affiliate_payouts or payment_intents.affiliate_user_id back.
      expect({ file, found: WORD.test(statements) }).toEqual({ file, found: false });
      // MUTATION: subscriptions.referred_by back.
      expect({ file, found: /\breferred_by\b/.test(statements) }).toEqual({ file, found: false });
    }
  });
});
