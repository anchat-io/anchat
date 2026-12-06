/**
 * Migrations 0187 (server) and 0190 (device): gift codes.
 *
 * The migrations rebuilt both copies of `subscriptions` with 'GIFT' in their
 * source list, keeping the rows that existed; since the baseline
 * squash a fresh namespace or device has none, and the sources are held with
 * the entitlement lines (entitlement-lines-migration.test.ts). What is held
 * here is the gift tables as the server schema ends.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
type Row = Record<string, unknown>;
const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Row[];

describe("the gift tables (0187)", () => {
  const db = () => {
    const d = new DatabaseSync(":memory:");
    d.exec(readFileSync(join(ROOT, "db", "schema.server.sql"), "utf8"));
    return d;
  };
  const code = (d: DatabaseSync, over: Record<string, unknown> = {}) => {
    const v = {
      code_hash: "h",
      tier: "VIP",
      period: "6mo",
      max_redemptions: 1,
      expires_at: 1,
      created_at: 1,
      ...over,
    };
    return d
      .prepare(
        `INSERT INTO gift_codes (code_hash, tier, period, max_redemptions, expires_at, created_at)
         VALUES (:code_hash, :tier, :period, :max_redemptions, :expires_at, :created_at)`,
      )
      .run(v as never);
  };

  it("holds a code with its limits, and refuses a tier, a period or a limit outside the rules", () => {
    const d = db();
    expect(() => code(d)).not.toThrow();
    expect(rows(d, `SELECT redeemed_count, revoked_at, note FROM gift_codes`)).toEqual([
      { redeemed_count: 0, revoked_at: null, note: null },
    ]);
    expect(() => code(d, { code_hash: "t", tier: "FREE" })).toThrow(/constraint failed/);
    expect(() => code(d, { code_hash: "p", period: "2mo" })).toThrow(/constraint failed/);
    expect(() => code(d, { code_hash: "m", max_redemptions: 0 })).toThrow(/constraint failed/);
    expect(() => code(d)).toThrow(/constraint failed/);
  });

  it("lets an account redeem a code once", () => {
    const d = db();
    const red = d.prepare(
      `INSERT INTO gift_redemptions (code_hash, user_id, redeemed_at) VALUES (?, ?, 1)`,
    );
    red.run("h", "carol");
    red.run("h", "dave");
    red.run("g", "carol");
    expect(() => red.run("h", "carol")).toThrow(/constraint failed/);
  });
});
