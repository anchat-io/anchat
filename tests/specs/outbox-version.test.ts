/**
 * An overwriting write carries what its device knew, and a write refused as
 * stale converges to the server's value.
 *
 * Across two devices of one account the server applied a value's writes in
 * the order they ARRIVED: B changed a setting while offline, A changed it back,
 * B came online, and B's older decision won on both. The server now judges each
 * such write by `base_seq` — how far this device had read the write's home topic
 * when the user decided — and refuses a stale one by name (serverless/oramahost/
 * decisions.go; executed in the *-sql specs). Mutes, chat pins, folders and
 * backgrounds left this mechanism: they are account records, judged by
 * their own compare-and-set (account-records.test.ts). This file holds the
 * client's half:
 *
 *   - the outbox stamps base_seq in the decision's own transaction, from the
 *     home topic's cursor (and the row's home-axis seq where a copy can reach
 *     the device first), and every judged function is one the outbox stamps;
 *   - a stale refusal closes the row, is never sent again, and brings the
 *     device to the server's value — through the REAL sync engine and apply
 *     handlers over a real SQLite. That it is told to nobody is
 *     stale-write-not-told.test.ts.
 *
 * RULE FOR THIS FILE: every assertion traces to that.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { makeRpc } from "../helpers/sync";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { UserRepository, UserSettingsRepository } from "@/data/repositories/UserRepositories";
import { toggleUserSetting } from "@/core/use-cases/settings";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { applyUserSettingsUpdated } from "@/infrastructure/sync/applyHandlers/settingsBackground";
import { ORDERED_OPS } from "@/infrastructure/sync/outboxOrder";
import {
  STALE_WRITE,
  UNVERSIONED,
  VERSIONED_OPS,
  convergeStaleWriteThrough,
  staleWriteOf,
  type StaleWriteRefusal,
} from "@/infrastructure/sync/outboxVersion";
import { RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";

const ROOT = resolve(__dirname, "..", "..");
const ME = "user-1";
const SETTINGS = `user/${ME}/settings`;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, ms = 1_500) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
}

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, ME);
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
  jest.restoreAllMocks();
});
beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});

const setCursor = (topic: string, seq: number) =>
  f.raw
    .prepare(`INSERT INTO local_sync_state (topic, last_seq, last_synced_at) VALUES (?, ?, '')`)
    .run(topic, seq);
const payloadOf = (id: string) =>
  JSON.parse(
    (f.raw.prepare(`SELECT payload FROM outbox WHERE outbox_id = ?`).get(id) as { payload: string })
      .payload,
  ) as Record<string, unknown>;
const enqueue = (op: string, payload: Record<string, unknown>, conversationId?: string) =>
  f.db.runInTransaction(tx =>
    outbox.enqueue(tx, {
      op,
      idempotency_key: `${op}:${Math.random()}`,
      payload,
      conversation_id: conversationId,
    }),
  );

// -----------------------------------------------------------------------------
// Every judged function is one the outbox stamps, and every ordered op is said
// -----------------------------------------------------------------------------

describe("which writes carry base_seq", () => {
  const functionOf = (op: string) =>
    resolve(ROOT, "serverless", op.replace(/\./g, "-"), "function.go");

  it("every op the outbox orders carries a version or says why not, never both", () => {
    // MUTATION: an overwriting op ordered by the outbox and judged by nothing.
    const neither = [...ORDERED_OPS].filter(op => !VERSIONED_OPS.has(op) && !(op in UNVERSIONED));
    expect(neither).toEqual([]);
    for (const op of VERSIONED_OPS) expect(UNVERSIONED).not.toHaveProperty(op);
    for (const why of Object.values(UNVERSIONED)) expect(why.length).toBeGreaterThan(20);
  });

  it("every op the outbox stamps is judged by its function, from the base_seq it is sent", () => {
    for (const op of VERSIONED_OPS) {
      const source = readFileSync(functionOf(op), "utf8");
      // MUTATION: a function that reads no base_seq — the stamp goes nowhere.
      expect([op, /`json:"base_seq"`/.test(source)]).toEqual([op, true]);
      expect([op, /\.Decide\(/.test(source)]).toEqual([op, true]);
    }
  });

  it("every function that judges a write is one the outbox stamps", () => {
    const dirs = readdirSync(resolve(ROOT, "serverless")).filter(d =>
      existsSync(resolve(ROOT, "serverless", d, "function.go")),
    );
    const judging = dirs.filter(d =>
      /\.Decide\(/.test(readFileSync(resolve(ROOT, "serverless", d, "function.go"), "utf8")),
    );
    const stamped = new Set([...VERSIONED_OPS].map(op => op.replace(/\./g, "-")));
    // MUTATION: a function judging by base_seq that the outbox never sends one
    // to — every write of it refused `base_seq_required`.
    expect(judging.filter(d => !stamped.has(d))).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// The stamp
// -----------------------------------------------------------------------------

describe("the outbox stamps base_seq in the decision's transaction", () => {
  it("from the home topic's cursor", async () => {
    setCursor(SETTINGS, 41);

    const { outbox_id } = await enqueue("user-settings.update", {
      user_id: ME,
      changes: { message_preview: 0 },
    });

    // MUTATION: the stamp read from another topic, or left out.
    expect(payloadOf(outbox_id).base_seq).toBe(41);
  });

  it("0 for a topic this device has read nothing of — an answer, never absent", async () => {
    const { outbox_id } = await enqueue("block.group", { user_id: ME, conversation_id: "g1" });

    expect(payloadOf(outbox_id).base_seq).toBe(0);
  });

  it("fixed when the user decided: a cursor that moves while the row waits changes nothing", async () => {
    setCursor(SETTINGS, 41);
    const { outbox_id } = await enqueue("user-settings.update", {
      user_id: ME,
      changes: { message_preview: 1 },
    });

    f.raw.prepare(`UPDATE local_sync_state SET last_seq = 90 WHERE topic = ?`).run(SETTINGS);

    // MUTATION: the base read at send time — a stale write passing as one that knew.
    expect(payloadOf(outbox_id).base_seq).toBe(41);
  });

  it("the higher of the cursor and the row's home-axis seq where a copy on the feed can come first", async () => {
    setCursor("conversation/c1", 10);
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, server_seq)
         VALUES ('c1', 'GROUP', ?, '', '', 14)`,
      )
      .run(ME);

    const { outbox_id } = await enqueue(
      "conversation.update",
      { conversation_id: "c1", changes: { name: "x" } },
      "c1",
    );

    // MUTATION: the cursor alone — a rename made knowing the feed's copy of the
    // last one refused, and the device left showing its own for good.
    expect(payloadOf(outbox_id).base_seq).toBe(14);
  });

  it("a room's home is its parent group's topic", async () => {
    setCursor("conversation/g1", 33);

    const { outbox_id } = await enqueue("room.update", { room_id: "r1", changes: {} }, "g1");

    expect(payloadOf(outbox_id).base_seq).toBe(33);
  });

  it("nothing on a write the server does not judge", async () => {
    setCursor(SETTINGS, 41);

    const { outbox_id } = await enqueue("conversation.privacy-exception-set", {
      conversation_id: "c1",
      user_id: ME,
      ghost_trail_exempt: 1,
    });

    expect(payloadOf(outbox_id)).not.toHaveProperty("base_seq");
  });

  it("a caller that names base_seq itself is a bug, refused at the enqueue with nothing queued", async () => {
    await expect(
      enqueue("user-settings.update", { user_id: ME, changes: {}, base_seq: 3 }),
    ).rejects.toThrow(/already names base_seq/);
    expect((f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get() as { n: number }).n).toBe(0);
  });

  it("a write that cannot name its home is refused at the enqueue", async () => {
    await expect(enqueue("user-settings.update", { changes: {} })).rejects.toThrow(
      /user-settings\.update payload has no user_id/,
    );
  });
});

// -----------------------------------------------------------------------------
// The refusal
// -----------------------------------------------------------------------------

const staleDetails = (over: Record<string, unknown> = {}) => ({
  reason: STALE_WRITE,
  topic: SETTINGS,
  base_seq: 0,
  server_seq: 2,
  restore: null,
  ...over,
});

describe("a stale write's refusal", () => {
  it("is read as the server built it, and a malformed one is said, never guessed", () => {
    expect(staleWriteOf(staleDetails())).toEqual({
      topic: SETTINGS,
      serverSeq: 2,
      baseSeq: 0,
      restore: null,
    });
    expect(staleWriteOf({ reason: "taken" })).toBeNull();
    // MUTATION: a refusal without its topic converged from a guessed one.
    expect(() => staleWriteOf(staleDetails({ topic: undefined }))).toThrow(/without its topic/);
    expect(() => staleWriteOf(staleDetails({ restore: { type: 1 } }))).toThrow(/malformed restore/);
  });
});

function startFlusher(
  invoke: (op: string, payload: Record<string, unknown>) => Promise<unknown>,
  converge: (r: StaleWriteRefusal) => Promise<void>,
  emitted?: { topic: string; payload?: unknown }[],
) {
  const { deps } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      db: f.db,
      emitter: {
        ...deps.emitter,
        emitImmediate: (topic: string, payload?: unknown) => emitted?.push({ topic, payload }),
      },
      sentCallCount: (() => {
        let n = 0;
        return () => n++;
      })(),
      convergeStaleWrite: converge,
      rpc: {
        invoke,
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { maxAttempts: 8, kickDebounceMs: 1 },
  );
  return flusher.start();
}

const rowOf = (id: string) =>
  f.raw.prepare(`SELECT status, terminal, attempts FROM outbox WHERE outbox_id = ?`).get(id) as {
    status: string;
    terminal: number;
    attempts: number;
  };

/** The flusher's lines that say a request FAILED (not its outcomes). */
const failureLines = () =>
  (logger.warn as jest.Mock).mock.calls.filter(c => c[0] === "outbox.failed");

describe("the flusher on a stale write", () => {
  beforeEach(() => {
    jest.spyOn(logger, "info").mockImplementation(() => {});
    jest.spyOn(logger, "warn").mockImplementation(() => {});
  });

  it("closes the row for good, sends it once, says it, and converges from what the refusal names", async () => {
    const { outbox_id } = await enqueue("user-settings.update", {
      user_id: ME,
      changes: { message_preview: 0 },
    });
    const sent: string[] = [];
    const converged: StaleWriteRefusal[] = [];
    const emitted: { topic: string; payload?: unknown }[] = [];
    await startFlusher(
      async op => {
        sent.push(op);
        throw new RpcError({
          code: "CONFLICT",
          message: "stale_write",
          retryable: false,
          details: staleDetails(),
        });
      },
      async r => {
        converged.push(r);
      },
      emitted,
    );
    await until(() => converged.length === 1);
    await sleep(40);

    // Classified before anything is said: the outcome has its own
    // line, and no failure line ahead of it. MUTATION: the failure line printed
    // for every refusal again — two facts, one representation.
    expect(failureLines()).toEqual([]);
    expect(logger.info).toHaveBeenCalledWith(
      "outbox.stale_write",
      expect.objectContaining({ op: "user-settings.update", topic: SETTINGS }),
    );

    // MUTATION: the row sent again (a stale write retried) or left due.
    expect(sent).toEqual(["user-settings.update"]);
    expect(rowOf(outbox_id)).toMatchObject({ status: "FAILED", terminal: 1 });
    expect(converged).toEqual([{ topic: SETTINGS, serverSeq: 2, baseSeq: 0, restore: null }]);
    // Said like every write that dies, by its own reason.
    expect(emitted.filter(e => e.topic === "outbox_op_failed").map(e => e.payload)).toEqual([
      expect.objectContaining({
        op: "user-settings.update",
        code: "CONFLICT",
        reason: STALE_WRITE,
      }),
    ]);
  });

  it("lets the next write of the same value go once the refused one is closed", async () => {
    const first = await enqueue("user-settings.update", {
      user_id: ME,
      changes: { message_preview: 0 },
    });
    const second = await enqueue("user-settings.update", {
      user_id: ME,
      changes: { message_preview: 1 },
    });
    const sent: string[] = [];
    await startFlusher(
      async (op, payload) => {
        const value = (payload.changes as { message_preview: number }).message_preview;
        sent.push(`${op}:${value}`);
        if (value === 0) {
          throw new RpcError({
            code: "CONFLICT",
            message: "stale_write",
            retryable: false,
            details: staleDetails(),
          });
        }
        return { ok: true, server_seq: 3 };
      },
      async () => {},
    );
    await until(() => rowOf(second.outbox_id).status === "SYNCED");

    expect(sent).toEqual(["user-settings.update:0", "user-settings.update:1"]);
    expect(rowOf(first.outbox_id)).toMatchObject({ status: "FAILED", terminal: 1 });
  });

  it("still says a refusal that is NOT a stale write as the failure it is", async () => {
    const { outbox_id } = await enqueue("user-settings.update", {
      user_id: ME,
      changes: { message_preview: 0 },
    });
    await startFlusher(
      async () => {
        throw new RpcError({
          code: "CONFLICT",
          message: "nothing to change",
          retryable: false,
          details: { reason: "something_else" },
        });
      },
      async () => {},
    );
    await until(() => rowOf(outbox_id).status === "FAILED");

    // MUTATION: every CONFLICT taken for a stale write — a real refusal would
    // be told to nobody.
    expect(failureLines()).toHaveLength(1);
    expect(failureLines()[0][1]).toMatchObject({ op: "user-settings.update", outbox_id });
    expect(logger.info).not.toHaveBeenCalledWith("outbox.stale_write", expect.anything());
  });
});

// -----------------------------------------------------------------------------
// Convergence, end to end on this device
// -----------------------------------------------------------------------------

describe("B turned message previews off offline, A turned them on: B converges to on", () => {
  it("B's change is refused, and the newer decision on the settings topic takes B's value away", async () => {
    const userSettingsRepo = new UserSettingsRepository(f.db as never);
    // B had read its settings topic up to seq 5.
    setCursor(SETTINGS, 5);
    await toggleUserSetting(
      { userId: ME, field: "message_preview", value: false },
      { db: f.db, userSettingsRepo, outbox },
    );
    const previews = () =>
      (
        f.raw
          .prepare(`SELECT message_preview AS v FROM user_settings WHERE user_id = ?`)
          .get(ME) as {
          v: number;
        }
      ).v;
    expect(previews()).toBe(0);

    // Meanwhile A turned them off (6) and on again (7). The settings topic, as B reads it.
    const row = (seq: number, value: number) => ({
      user_id: ME,
      notifications_enabled: 1,
      invite_only_enabled: 0,
      screenshot_block_enabled: 0,
      touch_reveal_enabled: 0,
      voice_mask_enabled: 0,
      message_preview: value,
      typing_indicators_enabled: 1,
      privacy_level: "CONTACTS_ONLY",
      allow_group_invites: 1,
      theme: "AUTO",
      dm_background_id: null,
      updated_at: `2026-10-31T10:00:0${seq}.000Z`,
      server_seq: seq,
    });
    const settingsEvents = [6, 7].map(seq => ({
      event_id: `e${seq}`,
      topic: SETTINGS,
      seq,
      type: "user_settings.updated",
      server_timestamp: 0,
      data: row(seq, seq === 6 ? 0 : 1),
    }));
    const rpc = makeRpc(async (topic, since) => ({
      events: topic === SETTINGS ? settingsEvents.filter(e => e.seq > since) : [],
      latest_seq: topic === SETTINGS ? 7 : 0,
      has_more: false,
    }));
    const engine = new SyncEngine({
      rpc,
      db: f.db,
      syncState: new SyncStateRepository(f.db as never),
      emitter: { emit: () => {}, emitImmediate: () => {}, on: () => () => {} },
      deviceId: async () => "ios-b",
    } as never);
    engine.registerHandler(
      "user_settings.updated",
      applyUserSettingsUpdated({ userSettingsRepo } as never),
    );

    let sentBase: unknown = null;
    let converged = false;
    await startFlusher(
      async (_op, payload) => {
        sentBase = payload.base_seq;
        // The server's answer to a change decided at base 5 after A's at 7.
        throw new RpcError({
          code: "CONFLICT",
          message: "stale_write",
          retryable: false,
          details: staleDetails({ base_seq: 5, server_seq: 7 }),
        });
      },
      async r => {
        await convergeStaleWriteThrough(engine)(r);
        converged = true;
      },
    );
    await until(() => converged);

    expect(sentBase).toBe(5);
    // MUTATION: convergence that only logs — B shows previews off, A on.
    expect(previews()).toBe(1);
    expect(
      (
        f.raw.prepare(`SELECT last_seq FROM local_sync_state WHERE topic = ?`).get(SETTINGS) as {
          last_seq: number;
        }
      ).last_seq,
    ).toBe(7);
  });
});
