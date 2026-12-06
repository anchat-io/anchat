/**
 * Single-flight on the read connection (LocalDb.coalesceRead).
 *
 * The mechanism earns its place by a measurement: opening a chat issued 25-42
 * reads on a connection that serializes them, and 6-9 of those were literal
 * duplicates — the same `findById` for the same conversation, four times in one
 * tick, because four consumers each need that row and each asks for it.
 *
 * What makes it safe to merge them is that NOTHING IS RETAINED. These tests
 * hold it to exactly that: it must merge what is simultaneous, and it must
 * forget immediately, because the moment it remembers anything it becomes a
 * cache with no invalidation story in an app that runs for hours.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;

/** Counts only reads that reached the connection; joiners are counted apart. */
function reads(fixture: LocalDbFixture): { started: number; coalesced: number } {
  const a = fixture.db.readActivity();
  return { started: a.started, coalesced: a.coalesced };
}

beforeEach(async () => {
  f = await makeLocalDb();
  await f.db.execute(
    `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
     VALUES ('c1', 'DIRECT', 'u1', '2026-09-22T00:00:00.000Z', '2026-09-22T00:00:00.000Z')`,
  );
  await f.db.execute(
    `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
     VALUES ('c2', 'GROUP', 'u1', '2026-09-22T00:00:00.000Z', '2026-09-22T00:00:00.000Z')`,
  );
});
afterEach(async () => {
  await f.close();
});

describe("identical reads issued together", () => {
  it("reach the connection once", async () => {
    const before = reads(f);
    const sql = `SELECT * FROM conversations WHERE conversation_id = ?`;

    // Four consumers, same tick, same row — the shape measured on device.
    const rows = await Promise.all([
      f.db.get(sql, ["c1"]),
      f.db.get(sql, ["c1"]),
      f.db.get(sql, ["c1"]),
      f.db.get(sql, ["c1"]),
    ]);

    const after = reads(f);
    expect(after.started - before.started).toBe(1);
    expect(after.coalesced - before.coalesced).toBe(3);
    // And every caller is answered — merging must not drop anyone.
    for (const row of rows) {
      expect(row).toMatchObject({ conversation_id: "c1" });
    }
  });

  it("keeps different arguments apart", async () => {
    const before = reads(f);
    const sql = `SELECT * FROM conversations WHERE conversation_id = ?`;

    const [a, b] = await Promise.all([f.db.get(sql, ["c1"]), f.db.get(sql, ["c2"])]);

    // The key is the query AND its arguments. Collapsing on SQL text alone
    // would answer one conversation with another's row.
    expect(reads(f).started - before.started).toBe(2);
    expect(a).toMatchObject({ conversation_id: "c1" });
    expect(b).toMatchObject({ conversation_id: "c2" });
  });

  it("gives each caller its own array", async () => {
    const sql = `SELECT * FROM conversations ORDER BY conversation_id`;
    const [first, second] = await Promise.all([f.db.getAll(sql), f.db.getAll(sql)]);

    expect(first).not.toBe(second);
    // Two callers holding ONE array are a single `sort()` away from corrupting
    // each other, and neither can tell it is holding something shared.
    first.reverse();
    expect((second[0] as { conversation_id: string }).conversation_id).toBe("c1");
  });
});

describe("what it refuses to remember", () => {
  it("issues a fresh read once the first has settled", async () => {
    const sql = `SELECT * FROM conversations WHERE conversation_id = ?`;
    const before = reads(f);

    await f.db.get(sql, ["c1"]);
    await f.db.get(sql, ["c1"]);

    // Sequential, not simultaneous. A cache would answer the second from
    // memory; this must go back to the database, because nothing was kept.
    expect(reads(f).started - before.started).toBe(2);
    expect(reads(f).coalesced - before.coalesced).toBe(0);
  });

  it("sees a write that landed between two reads", async () => {
    const sql = `SELECT conversation_type FROM conversations WHERE conversation_id = ?`;
    expect(await f.db.get(sql, ["c1"])).toMatchObject({ conversation_type: "DIRECT" });

    await f.db.execute(`UPDATE conversations SET conversation_type = ? WHERE conversation_id = ?`, [
      "GROUP",
      "c1",
    ]);

    // The staleness a cache would introduce, asserted absent.
    expect(await f.db.get(sql, ["c1"])).toMatchObject({ conversation_type: "GROUP" });
  });

  it("drops a failed read so the next caller retries it", async () => {
    const bad = `SELECT * FROM table_that_does_not_exist`;
    await expect(f.db.getAll(bad)).rejects.toThrow();

    // A remembered rejection would turn one transient failure into a
    // permanent one for every later caller of the same query.
    const before = reads(f);
    await expect(f.db.getAll(bad)).rejects.toThrow();
    expect(reads(f).started - before.started).toBe(1);
  });

  it("shares one failure with everyone who joined it", async () => {
    const bad = `SELECT * FROM table_that_does_not_exist`;
    const results = await Promise.allSettled([f.db.getAll(bad), f.db.getAll(bad)]);

    // Joiners asked the same question; they get the same answer, including
    // when the answer is an error. Silently resolving one of them would be
    // the failure this codebase forbids most.
    expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
  });
});

describe("the read-your-own-write path", () => {
  it("does not go through the merge at all", async () => {
    const before = reads(f);

    await Promise.all([
      f.db.getFresh(`SELECT * FROM conversations WHERE conversation_id = ?`, ["c1"]),
      f.db.getFresh(`SELECT * FROM conversations WHERE conversation_id = ?`, ["c1"]),
    ]);

    // `getFresh` exists for reads that must observe a write that just landed. Handing one of them a snapshot taken before that write is the
    // exact bug it was added to fix, so it stays off this path entirely —
    // neither issued through it nor counted by it.
    expect(reads(f).started - before.started).toBe(0);
    expect(reads(f).coalesced - before.coalesced).toBe(0);
  });
});
