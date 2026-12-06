/**
 * subscription.crypto-confirm's credit, EXECUTED (the APK's
 * in-app crypto payment).
 *
 * The exact statements serverless/subscription-crypto-confirm commits — written
 * to tests/vectors/crypto-confirm-ops.json by its vectors_test.go, which fails
 * when the code stops producing them — run against a real SQLite with
 * db/schema.server.sql. What each case holds is the rule:
 *
 *  - a credit marks the quote PAID with the transaction, writes the CRYPTO line
 *    (bound to the transaction and the quote, 7 days' grace), its event and the
 *    tier announcement, in one commit;
 *  - one transaction credits one quote: named for a second quote it is refused
 *    SIGNATURE_USED in the commit and writes nothing;
 *  - a credited quote takes no second transaction (its record holds the quote's
 *    key), a refused one none at all (QUOTE_REFUSED), another account's is not
 *    found;
 *  - the UNIQUE indexes hold the same without the guard.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";

const ROOT = join(__dirname, "..", "..");

interface Op {
  kind: "exec" | "query";
  sql: string;
  args?: unknown[];
}
interface Vector {
  name: string;
  quote_id: string;
  signature: string;
  ops: Op[];
}
const VECTORS = Object.fromEntries(
  (
    JSON.parse(
      readFileSync(join(ROOT, "tests", "vectors", "crypto-confirm-ops.json"), "utf8"),
    ) as Vector[]
  ).map(v => [v.name, v]),
);
const Q1_A = VECTORS["Q1 paid with A"];
const Q2_A = VECTORS["Q2 paid with A"];
const Q1_B = VECTORS["Q1 paid with B"];

// The quote's creation, as the vectors' clock reads it (quotedMs).
const QUOTED = 1800000000000;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

let db: DatabaseSync;
beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  quote(Q1_A.quote_id, "carol");
  quote(Q2_A.quote_id, "carol");
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const one = (sql: string, ...args: unknown[]) => all(sql, ...args)[0];
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, any>;

function quote(id: string, user: string, status = "OPEN"): void {
  db.prepare(
    `INSERT INTO crypto_quotes (quote_id, user_id, payer_address, recipient, tier, period, currency, mint,
       amount_base_units, usd_price, created_at, valid_until, status)
     VALUES (?, ?, 'payer', 'fixture-treasury', 'VIP', '1mo', 'USDC', ?, '20000000', 20, ?, ?, ?)`,
  ).run(id, user, USDC, QUOTED, QUOTED + 600000, status);
}

function run(ops: Op[]): { reads: Rows[] } | { failedAt: number; constraint: boolean } {
  const reads: Rows[] = [];
  db.exec("BEGIN");
  for (const [i, op] of ops.entries()) {
    try {
      const st = db.prepare(op.sql);
      const args = (op.args ?? []) as never[];
      if (op.kind === "query") reads.push(st.all(...args) as Rows);
      else st.run(...args);
    } catch (e) {
      db.exec("ROLLBACK");
      return { failedAt: i, constraint: /constraint failed/.test(String(e)) };
    }
  }
  db.exec("COMMIT");
  return { reads };
}
const committed = (v: Vector) => {
  const r = run(v.ops);
  if ("failedAt" in r) throw new Error(`statement ${r.failedAt} failed`);
  return r;
};
const record = (reads: Rows[]) => {
  const r = reads[reads.length - 1][0];
  return { applied: r.applied, answer: json(r.answer) };
};

describe("a credit", () => {
  test("marks the quote PAID and writes the CRYPTO line, its event and the announcement in one commit", () => {
    const { reads } = committed(Q1_A);
    expect(
      one(`SELECT status, tx_signature FROM crypto_quotes WHERE quote_id = ?`, Q1_A.quote_id),
    ).toEqual({
      status: "PAID",
      tx_signature: Q1_A.signature,
    });
    const line = one(`SELECT * FROM subscriptions`);
    expect(line).toMatchObject({
      subscription_id: `sub_crypto_${Q1_A.quote_id}`,
      user_id: "carol",
      tier: "VIP",
      source: "CRYPTO",
      payment_tx_signature: Q1_A.signature,
      payment_reference: Q1_A.quote_id,
      payment_token: "USDC",
      payment_amount: "20000000",
      payment_period: "MONTH",
    });
    // 30 days from now, and 7 days' grace past it.
    const at = (m: string) =>
      (db.prepare(`SELECT datetime('now', ?) AS d`).get(m) as { d: string }).d;
    expect(line.expires_at).toBe(at("+30 days"));
    expect(line.access_until).toBe(at("+37 days"));
    const ev = all(`SELECT type, data FROM events WHERE topic = 'user/carol/account'`);
    expect(ev.map(e => e.type)).toEqual(["subscription.created"]);
    expect(json(ev[0].data)).toMatchObject({ source: "CRYPTO", tier: "VIP", server_seq: 1 });
    expect(all(`SELECT type FROM events WHERE topic = 'user/carol/feed'`)).toEqual([
      { type: "user.tier_changed" },
    ]);
    const rec = record(reads);
    expect(rec.applied).toBe(1);
    expect(rec.answer.result).toMatchObject({ source: "CRYPTO", tier: "VIP", currency: "USDC" });
  });
});

describe("one transaction, one quote", () => {
  test("a transaction credited once is refused for a second quote, which stays open", () => {
    committed(Q1_A);
    const { reads } = committed(Q2_A);
    const rec = record(reads);
    expect(rec.applied).toBe(0);
    expect(rec.answer.error.code).toBe("SIGNATURE_USED");
    expect(
      one(`SELECT status, tx_signature FROM crypto_quotes WHERE quote_id = ?`, Q2_A.quote_id),
    ).toEqual({
      status: "OPEN",
      tx_signature: null,
    });
    expect(all(`SELECT subscription_id FROM subscriptions`)).toHaveLength(1);
  });

  test("a credited quote takes no second transaction", () => {
    committed(Q1_A);
    // The confirm is keyed by its quote: a second transaction for it is another
    // request under the same key, refused at the record (the function answers
    // CONFLICT from it), and the whole commit is undone.
    const second = run(Q1_B.ops);
    expect(second).toEqual({ failedAt: 2, constraint: true });
    expect(Q1_B.ops[2].sql).toContain("INSERT INTO idempotency_log");
    expect(all(`SELECT subscription_id FROM subscriptions`)).toHaveLength(1);
    expect(one(`SELECT tx_signature FROM crypto_quotes WHERE quote_id = ?`, Q1_A.quote_id)).toEqual(
      {
        tx_signature: Q1_A.signature,
      },
    );
  });

  test("a transaction recorded on a refused quote credits no other", () => {
    db.prepare(
      `UPDATE crypto_quotes SET status = 'REFUSED', refusal = 'AMOUNT_MISMATCH', tx_signature = ? WHERE quote_id = ?`,
    ).run(Q1_A.signature, Q1_A.quote_id);
    const rec = record(committed(Q2_A).reads);
    expect(rec.answer.error.code).toBe("SIGNATURE_USED");
    expect(all(`SELECT * FROM subscriptions`)).toEqual([]);
  });

  test("a refused quote takes nothing", () => {
    db.prepare(
      `UPDATE crypto_quotes SET status = 'REFUSED', refusal = 'WRONG_MINT' WHERE quote_id = ?`,
    ).run(Q1_A.quote_id);
    const rec = record(committed(Q1_A).reads);
    expect(rec.answer.error.code).toBe("QUOTE_REFUSED");
    expect(all(`SELECT * FROM subscriptions`)).toEqual([]);
  });

  test("another account's quote is not found", () => {
    db.prepare(`UPDATE crypto_quotes SET user_id = 'dave' WHERE quote_id = ?`).run(Q1_A.quote_id);
    const rec = record(committed(Q1_A).reads);
    expect(rec.answer.error.code).toBe("QUOTE_NOT_FOUND");
    expect(all(`SELECT * FROM subscriptions`)).toEqual([]);
  });

  test("without the guard, the unique indexes refuse a second use of a transaction", () => {
    committed(Q1_A);
    expect(() =>
      db
        .prepare(`UPDATE crypto_quotes SET tx_signature = ? WHERE quote_id = ?`)
        .run(Q1_A.signature, Q2_A.quote_id),
    ).toThrow(/UNIQUE constraint failed/);
    expect(() =>
      db
        .prepare(
          `INSERT INTO subscriptions (subscription_id, user_id, tier, source, starts_at, payment_tx_signature, created_at, updated_at)
           VALUES ('x', 'carol', 'VIP', 'CRYPTO', 't', ?, 't', 't')`,
        )
        .run(Q1_A.signature),
    ).toThrow(/UNIQUE constraint failed/);
  });
});
