/**
 * user-settings.update and user-settings.rotate-stealth-code, EXECUTED, across
 * two devices of one account (serverless/oramahost/decisions.go).
 *
 * The exact statements the two functions commit — written to
 * tests/vectors/user-settings-{update,rotate-stealth-code}-ops.json by their
 * vectors_test.go, which fail when the code stops producing them — run against
 * a real SQLite with db/schema.server.sql. The rotation's drawn code is held
 * there as CODE00 and its tag, which is what is stored, as zeros.
 *
 * What each case holds is the rule: each setting is its own value, taken only
 * from a device that knew its last decision (base_seq at or above that
 * decision's seq) or from the device that made it. Two devices changing two
 * different settings both stand; a setting changed on a stale view is refused
 * `stale_write` and writes nothing. A rotation decides the same value as a
 * code written by Invite Only.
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
const vectorsOf = (fn: string) =>
  Object.fromEntries(
    (
      JSON.parse(readFileSync(join(ROOT, "tests", "vectors", `${fn}-ops.json`), "utf8")) as {
        name: string;
        ops: Op[];
      }[]
    ).map(v => [v.name, v.ops]),
  );
const UPDATE = vectorsOf("user-settings-update");
const ROTATE = vectorsOf("user-settings-rotate-stealth-code");
/** The device's code is never stored, and its tag is an argument: the vectors hold the tag as zeros. */
const TAG00 = "0".repeat(64);

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
});
afterEach(() => db.close());

type Rows = Record<string, unknown>[];

/** One commit, as the host runs it: every statement in one transaction. */
function committed(ops: Op[]): { reads: Rows[] } {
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
      throw new Error(`statement ${i} failed: ${String(e)}`);
    }
  }
  db.exec("COMMIT");
  return { reads };
}
const all = (sql: string, ...args: unknown[]) => db.prepare(sql).all(...(args as never[])) as Rows;
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;
const recordOf = (r: { reads: Rows[] }) => r.reads[r.reads.length - 1][0];
const settings = () =>
  all(
    `SELECT notifications_enabled, theme, invite_code_tag FROM user_settings WHERE user_id = 'user-1'`,
  )[0];
const events = () =>
  all(`SELECT seq, type FROM events WHERE topic = 'user/user-1/settings' ORDER BY seq`).map(e => [
    e.seq,
    e.type,
  ]);
const decisions = () =>
  all(
    `SELECT field, device, server_seq FROM state_decisions
      WHERE topic = 'user/user-1/settings' AND kind = 'settings' AND entity = '' ORDER BY field`,
  );

describe("settings across two devices of one account", () => {
  test("B picks a theme offline while A turns notifications off: two settings, both stand", () => {
    committed(UPDATE["A turns notifications off at base 0"]);

    const r = committed(UPDATE["B picks LIGHT at base 0"]);

    expect(recordOf(r).applied).toBe(1);
    expect(settings()).toMatchObject({ notifications_enabled: 0, theme: "LIGHT" });
    expect(decisions()).toEqual([
      { field: "notifications_enabled", device: "did-A", server_seq: 1 },
      { field: "theme", device: "did-B", server_seq: 2 },
    ]);
  });

  test("B picks a theme offline while A picked one: B's is refused and A's theme stays", () => {
    committed(UPDATE["A picks DARK at base 0"]);

    const r = committed(UPDATE["B picks LIGHT at base 0"]);

    expect(recordOf(r).applied).toBe(0);
    expect(json(recordOf(r).answer)).toEqual({
      result: null,
      error: {
        code: "CONFLICT",
        message: "stale_write",
        retryable: false,
        details: {
          reason: "stale_write",
          topic: "user/user-1/settings",
          base_seq: 0,
          server_seq: 1,
          restore: null,
        },
      },
    });
    expect(settings()).toMatchObject({ theme: "DARK" });
    expect(events()).toEqual([[1, "user-settings.updated"]]);
    expect(decisions()).toEqual([{ field: "theme", device: "did-A", server_seq: 1 }]);
  });

  test("a device that had read A's theme is taken", () => {
    committed(UPDATE["A picks DARK at base 0"]);

    const r = committed(UPDATE["B picks LIGHT at base 2"]);

    expect(recordOf(r).applied).toBe(1);
    expect(settings()).toMatchObject({ theme: "LIGHT" });
  });

  test("A's own second pick, queued before its first landed, is taken", () => {
    committed(UPDATE["A picks DARK at base 0"]);

    const r = committed(UPDATE["A picks SYSTEM at base 0"]);

    expect(recordOf(r).applied).toBe(1);
    expect(settings()).toMatchObject({ theme: "SYSTEM" });
  });

  test("a rotation queued offline on B after A rotated is refused, and A's code stands", () => {
    committed(ROTATE["A rotates at base 0"]);
    expect(settings()).toMatchObject({ invite_code_tag: TAG00 });

    const r = committed(ROTATE["B rotates at base 0"]);

    expect(recordOf(r).applied).toBe(0);
    expect((json(recordOf(r).answer).error as { details: unknown }).details).toMatchObject({
      reason: "stale_write",
      topic: "user/user-1/settings",
      server_seq: 1,
    });
    expect(events()).toEqual([[1, "stealth-code.rotated"]]);
  });

  test("a rotation and a code written by a settings change are one value", () => {
    committed(ROTATE["A rotates at base 0"]);

    const r = committed(UPDATE["B sets a code at base 0"]);

    expect(recordOf(r).applied).toBe(0);
    expect(settings()).toMatchObject({ invite_code_tag: TAG00 });
    expect(decisions()).toEqual([{ field: "invite_code", device: "did-A", server_seq: 1 }]);
  });
});

describe("the pair code's tag is one account's", () => {
  const TAG_A = "a".repeat(64);
  const TAG_B = "b".repeat(64);
  const give = (user: string, tag: string | null) =>
    db
      .prepare(
        `INSERT INTO user_settings (user_id, invite_code_tag) VALUES (?, ?)
         ON CONFLICT(user_id) DO UPDATE SET invite_code_tag = excluded.invite_code_tag`,
      )
      .run(user, tag);

  test("a tag another account holds fails the write on the unique index", () => {
    give("user-2", TAG_A);
    // MUTATION: a plain (non-unique) index lets two accounts hold one code, and the lookup finds the first.
    expect(() => give("user-1", TAG_A)).toThrow(/UNIQUE/);
  });

  test("the same account sending its own tag again is not a collision", () => {
    give("user-1", TAG_A);
    expect(() => give("user-1", TAG_A)).not.toThrow();
  });

  test("a cleared code (NULL) is held by any number of accounts, and a freed tag can be taken", () => {
    give("user-1", null);
    give("user-2", null);
    give("user-1", TAG_A);
    give("user-1", TAG_B);
    expect(() => give("user-2", TAG_A)).not.toThrow();
  });
});

describe("the retired receipts switch, as the event serves it", () => {
  const eventReceipts = () =>
    json(
      all(
        `SELECT data FROM events WHERE topic = 'user/user-1/settings' ORDER BY seq DESC LIMIT 1`,
      )[0].data,
    ).read_receipts_enabled;
  const seed = (ghost: number, receipts: number) =>
    db
      .prepare(
        `INSERT INTO user_settings (user_id, ghost_trail_enabled, read_receipts_enabled) VALUES ('user-1', ?, ?)`,
      )
      .run(ghost, receipts);

  // An older build binds the key and gates its direct and private-group receipts on it.
  test("is the inverse of Ghost Trail, whatever the stored column holds", () => {
    seed(1, 1); // split: Ghost Trail on, the old column left on
    committed(UPDATE["A turns notifications off at base 0"]);
    // MUTATION: the stored column served - the split account keeps publishing
    // on every older device.
    expect(eventReceipts()).toBe(0);
  });

  test("turns back on with Ghost Trail off, the stored column left off", () => {
    seed(1, 0);
    committed(UPDATE["B turns Ghost Trail off at base 0"]);
    expect(eventReceipts()).toBe(1);
    expect(all(`SELECT read_receipts_enabled FROM user_settings`)[0]).toEqual({
      read_receipts_enabled: 0,
    });
  });
});
