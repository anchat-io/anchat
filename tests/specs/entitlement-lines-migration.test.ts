/**
 * Migrations 0196 (server) and 0198 (device): entitlement lines.
 *
 * Every tier read asks one column: access_until IS NULL OR access_until > now.
 * The migrations converted devnet's and the test phones' rows (PAYMENT renamed
 * CRYPTO, its 7 days of grace written into access_until, the same rows granting
 * before and after); since the baseline squash a fresh namespace or device has no
 * row to convert, so what is held here is the table as the schema ends: the
 * sources it takes, the indexes and what they enforce, and the store columns
 * the server alone holds.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");

function schema(target: "server" | "local"): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(ROOT, "db", `schema.${target}.sql`), "utf8"));
  return db;
}
type Row = Record<string, unknown>;
const rows = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Row[];

describe.each([
  ["server", true],
  ["local", false],
] as const)("the %s subscriptions table", (target, isServer) => {
  it("takes the six sources, and refuses PAYMENT, NFT_LIFETIME and anything else", () => {
    const db = schema(target);
    const ins = (source: string) =>
      db
        .prepare(
          `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, created_at, updated_at${isServer ? ", store_id" : ""})
           VALUES (?, 'z', 'VIP', ?, 's', 'c', 'u'${isServer ? ", ?" : ""})`,
        )
        .run(
          ...((isServer
            ? [`x-${source}`, source, source === "APPLE" || source === "GOOGLE" ? `st-${source}` : null]
            : [`x-${source}`, source]) as never[]),
        );
    for (const source of ["CRYPTO", "APPLE", "GOOGLE", "ADMIN", "TRIAL", "GIFT"])
      expect(() => ins(source)).not.toThrow();
    // MUTATION: the rename undone, the dropped source back, or an open list.
    for (const source of ["PAYMENT", "NFT_LIFETIME", "COUPON"])
      expect(() => ins(source)).toThrow(/constraint failed/);
    db.close();
  });

  it("has its indexes, and one payment is one row", () => {
    const db = schema(target);
    const names = rows(
      db,
      `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'subscriptions' AND name LIKE 'idx_%' ORDER BY name`,
    ).map(r => r.name);
    expect(names).toEqual(
      isServer
        ? [
            "idx_subscriptions_payment_reference",
            "idx_subscriptions_payment_tx",
            "idx_subscriptions_store",
            "idx_subscriptions_store_verified",
            "idx_subscriptions_unannounced",
            "idx_subscriptions_user_access",
          ]
        : ["idx_subscriptions_payment_tx", "idx_subscriptions_user_access"],
    );
    const pay = (id: string) =>
      db
        .prepare(
          `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, payment_tx_signature, created_at, updated_at)
           VALUES (?, 'z', 'VIP', 'CRYPTO', 's', 'sig-0', 'c', 'u')`,
        )
        .run(id);
    pay("first");
    // MUTATION: the unique index on the transaction signature gone — one payment, two lines.
    expect(() => pay("dup")).toThrow(/constraint failed/);
    db.close();
  });

  it("holds the store id on the server alone, and access_until on both", () => {
    const db = schema(target);
    const cols = rows(db, `SELECT name FROM pragma_table_info('subscriptions')`).map(r => r.name);
    expect(cols.includes("store_id")).toBe(isServer);
    expect(cols.includes("last_verified_at")).toBe(isServer);
    expect(cols).toContain("access_until");
    db.close();
  });
});
