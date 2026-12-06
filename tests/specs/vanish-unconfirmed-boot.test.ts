/**
 * An app killed with "Vanish didn't confirm" on screen. The next start takes back
 * what has not left BEFORE the outbox sends it (`settleUnconfirmedVanishAtBoot`, run first in
 * `goLive`); when something may have left, the outcome is kept for Settings to show again.
 */
import { settleUnconfirmedVanishAtBoot } from "@/core/use-cases/settings";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { makeTestDb } from "../helpers/sqlite";

function rig(row: Record<string, unknown> | null, outcome: string | null = null) {
  const state = {
    record: { vanishKey: "vk-1", outcome } as { vanishKey: string; outcome: string | null } | null,
    discarded: [] as string[],
    held: false,
  };
  const deps = {
    db: {
      runInTransaction: async (fn: (tx: never) => Promise<unknown>) =>
        fn({
          getAll: async () => [],
          execute: async () => ({ rowsAffected: 1 }),
          emit: () => undefined,
        } as never),
    },
    outbox: {
      findByOpAndKeyIn: async () => row,
      findByIdIn: async () => null,
      discardTree: async (id: string) => void state.discarded.push(id),
    },
    jobs: { ofOutbox: async () => [], deleteOfOutbox: async () => undefined },
    groupOverlays: { deleteOverlay: async () => undefined },
    record: {
      read: async () => state.record,
      hold: async () => void (state.held = true),
      clear: async () => void (state.record = null),
      noteOutcome: async (_u: string, o: string) => {
        if (state.record) state.record.outcome = o;
      },
    },
  };
  return { state, run: () => settleUnconfirmedVanishAtBoot("u1", deps as never) };
}

describe("an unconfirmed Settings vanish is settled at the next start", () => {
  it("not yet sent: taken back before anything is sent, nothing to show, the record goes", async () => {
    const r = rig({ outbox_id: "o-vanish", status: "PENDING", attempts: 0, last_attempt_at: null });
    // MUTATION: not settled at the start — the queued vanish erases the account later.
    expect(await r.run()).toBeNull();
    expect(r.state.discarded).toEqual(["o-vanish"]);
    expect(r.state.record).toBeNull();
  });

  it("already in flight: kept, to be shown again in Settings", async () => {
    const r = rig({
      outbox_id: "o-vanish",
      status: "INFLIGHT",
      attempts: 1,
      last_attempt_at: "t",
    });
    expect(await r.run()).toEqual({ kind: "in-flight" });
    expect(r.state.record?.outcome).toBe(JSON.stringify({ kind: "in-flight" }));
    // A later start shows the same outcome without taking anything back again.
    expect(await r.run()).toEqual({ kind: "in-flight" });
  });

  it("nothing recorded: nothing done", async () => {
    const r = rig(null);
    r.state.record = null;
    expect(await r.run()).toBeNull();
  });
});

describe("a failed settle holds the vanish and its notices from the outbox", () => {
  it("held before the take-back: a take-back that throws leaves it held", async () => {
    const r = rig({ outbox_id: "o-vanish", status: "PENDING", attempts: 0, last_attempt_at: null });
    // The take-back's transaction fails (the database refuses, a bug).
    r.state.record = { vanishKey: "vk-1", outcome: null };
    const deps = {
      db: {
        runInTransaction: async () => {
          throw new Error("disk I/O error");
        },
      },
      outbox: {},
      jobs: {},
      groupOverlays: {},
      record: {
        read: async () => r.state.record,
        hold: async () => void (r.state.held = true),
        clear: async () => undefined,
        noteOutcome: async () => undefined,
      },
    };
    await expect(settleUnconfirmedVanishAtBoot("u1", deps as never)).rejects.toThrow("disk I/O");
    // MUTATION: not held — the outbox started after the failed settle sends the vanish.
    expect(r.state.held).toBe(true);
  });

  it("the outbox selects neither the vanish nor its notices while held", async () => {
    const db = makeTestDb();
    const outbox = new OutboxRepository(db as never, "u1");
    const ids = await db.runInTransaction(async tx => {
      const notice = await outbox.enqueue(
        tx as never,
        {
          op: "account.vanishing",
          idempotency_key: "n-1",
          payload: { x: 1 },
        } as never,
      );
      const vanish = await outbox.enqueue(
        tx as never,
        {
          op: "account.vanish",
          idempotency_key: "vk-1",
          payload: { x: 1 },
        } as never,
      );
      return { notice: notice.outbox_id, vanish: vanish.outbox_id };
    });
    db.raw
      .prepare(`INSERT INTO outbox_deadline_parents (outbox_id, parent_outbox_id) VALUES (?, ?)`)
      .run(ids.vanish, ids.notice);
    db.raw
      .prepare(
        `INSERT INTO vanish_unconfirmed (user_id, vanish_key, at_ms, outcome, held) VALUES ('u1', 'vk-1', 0, NULL, 1)`,
      )
      .run();
    const due = async () => (await outbox.peekDue(10)).map(r => r.op).sort();
    // MUTATION: the selector unchanged — the held vanish (or a notice of it) is sent.
    expect(await due()).toEqual([]);
    db.raw.prepare(`UPDATE vanish_unconfirmed SET held = 0`).run();
    expect((await due()).includes("account.vanishing")).toBe(true);
    db.close();
  });
});
